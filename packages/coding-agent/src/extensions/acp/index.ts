/** Only the user's environment supplies ACP launch commands, not project settings. */
import { isAbsolute } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import * as z from "zod/v4";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { AcpConnection, type AcpFamily, type Launch } from "./connection.ts";
import { AcpElicitation } from "./elicitation.ts";
import { AcpResponse } from "./response.ts";
import { ACP_SESSION, resumeId, routeKey, unsentUserCount } from "./resume.ts";
import { acpV1 } from "./v1.ts";
import { acpV2 } from "./v2.ts";

export default function acp(pi: ExtensionAPI): void {
	registerFamily(pi, acpV2);
	registerFamily(pi, acpV1);
}

function registerFamily(pi: ExtensionAPI, family: AcpFamily): void {
	const config = process.env[family.env];
	if (!config) return;

	const path = z.string().refine(isAbsolute, "Expected an absolute path");
	const roger = z
		.strictObject({
			cwd: path,
			peer: z.union([z.literal("local"), z.string().regex(/^[a-f0-9]{64}$/)]),
			dataDir: path.optional(),
			socket: path.optional(),
			mcp: z.array(z.string()).optional(),
			mcpOverAcp: z.array(z.string()).optional(),
		})
		.transform(({ cwd, peer, dataDir, socket, mcp, mcpOverAcp }): Launch => {
			const args = peer === "local" ? ["acp", "connect", "--local"] : ["acp", "connect", "--peer", peer];
			if (dataDir) args.push("--data-dir", dataDir);
			if (socket) args.push("--socket", socket);
			return { command: "roger", args, cwd, mcp, mcpOverAcp };
		});
	const stdio = z
		.strictObject({
			cwd: path,
			command: z.tuple([z.string().min(1)], z.string()),
			mcp: z.array(z.string()).optional(),
			mcpOverAcp: z.array(z.string()).optional(),
		})
		.transform(
			({ cwd, command: [command, ...args], mcp, mcpOverAcp }): Launch => ({ cwd, command, args, mcp, mcpOverAcp }),
		);
	const agents = z.record(z.string().regex(/^[\w.-]+$/), z.union([roger, stdio]));
	const parsed = agents.safeParse(JSON.parse(config));
	if (!parsed.success) throw new Error(`Invalid ${family.env}: ${z.prettifyError(parsed.error)}`);
	for (const [id, launch] of Object.entries(parsed.data)) registerAgent(pi, family, id, launch);
}

export function registerAgent(
	pi: ExtensionAPI,
	family: AcpFamily,
	id: string,
	launch: Omit<Launch, "cwd"> & { cwd?: string; start?: "select" | "prompt" },
	name = `${family.name} · ${id}`,
	label?: string,
): () => void {
	let connection: AcpConnection | undefined;
	let navigated = false;
	let unregister: (() => void) | undefined;
	const close = () => {
		unregister?.();
		unregister = undefined;
		const current = connection;
		connection = undefined;
		return current?.close();
	};
	function open(ctx: ExtensionContext) {
		if (connection?.disconnected) close();
		if (!connection) {
			const target = { ...launch, cwd: launch.cwd ?? ctx.cwd };
			const local = ctx.sessionManager.getSessionId();
			const route = routeKey(family, id, target);
			const previous = navigated ? undefined : resumeId(ctx.sessionManager, route);
			navigated = false;
			const elicitation = ctx.mode === "tui" && ctx.hasUI ? new AcpElicitation(ctx.ui, name) : undefined;
			connection = new AcpConnection(
				family,
				target,
				(message) => ctx.ui.notify(message, "warning"),
				previous,
				elicitation,
			);
			// Each turn_end handler rebuilds the branch preview. Subscribe only for the live model.
			const offEnd = pi.on("turn_end", ({ entries, message, outcome }) => {
				const remote = connection?.completedId;
				if (!remote || outcome !== "completed" || message.role !== "assistant") return;
				if (message.provider !== family.provider || message.model !== id) return;
				const data = { local, route, remote };
				return { entries: [...entries, { type: "custom", customType: ACP_SESSION, data }] };
			});
			// SDK hosts can dispose the session without emitting session_shutdown.
			const offCleanup = registerSessionResourceCleanup((disposed) => {
				if (disposed === undefined || disposed === local) close();
			});
			unregister = () => {
				offEnd();
				offCleanup();
			};
		}
		return connection;
	}
	const offShutdown = pi.on("session_shutdown", close);
	const offTree = pi.on("session_tree", () => {
		navigated = true;
		return close();
	});
	const offSelect = pi.on("model_select", async ({ model, source }, ctx) => {
		if (model.provider !== family.provider || model.id !== id) return close();
		if (launch.start !== "select" || source === "restore") return;
		const selected = open(ctx);
		try {
			await selected.ready;
		} catch (error) {
			if (connection !== selected) return;
			// Keep the failed handshake for the first prompt rather than reopening behind the user's back.
			await selected.close();
			ctx.ui.notify(`${name}: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	});

	pi.registerVirtualModel({
		provider: family.provider,
		id,
		name,
		label,
		explicitOnly: launch.start === "select",
		input: ["text"],
		route({ model, reason }, ctx) {
			if (reason !== "user") throw new Error(`ACP agents cannot handle a Pi ${reason} request`);
			const { ui } = ctx;

			async function run(response: AcpResponse, messages: readonly AgentMessage[], signal?: AbortSignal) {
				const pending = messages
					.slice(messages.findLastIndex((m) => m.role === "assistant") + 1)
					.filter((m) => m.role === "user");
				const count = unsentUserCount(ctx.sessionManager);
				const text = pending
					.slice(Math.max(0, pending.length - count))
					.map((m) => contentText(m.content))
					.join("\n");
				if (!text.trim()) throw new Error("ACP agents require a text prompt");
				signal?.throwIfAborted();
				// Surface post-idle background follow-up answers / corrections into the transcript.
				const onLate = (text: string) => {
					ctx.commitIdleBoundary?.([
						{ type: "custom_message", customType: "acp.background-answer", content: text, display: true },
					]);
				};
				const current = open(ctx);
				// Mark the input sent and retire the previous id before dispatch.
				// Only a completed turn can publish a new checkpoint.
				pi.appendEntry(ACP_SESSION, null);
				await current.prompt(text, response, signal, onLate);
			}
			return {
				model,
				thinkingLevel: "off",
				stream(messages, signal) {
					const response = new AcpResponse(model, () => ui.setStatus("acp", "ACP · remote tool"));
					void run(response, messages, signal)
						.catch((error) => {
							close();
							response.fail(error, signal?.aborted ?? false);
						})
						.finally(() => ui.setStatus("acp", undefined));
					return response.stream;
				},
			};
		},
	});
	return () => {
		close();
		offShutdown();
		offTree();
		offSelect();
		pi.unregisterVirtualModel(family.provider, id);
	};
}
