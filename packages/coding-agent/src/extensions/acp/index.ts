/** Only the user's environment supplies ACP launch commands, not project settings. */
import { isAbsolute } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import * as z from "zod/v4";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { AcpConnection, type AcpFamily, type Launch } from "./connection.ts";
import { AcpResponse } from "./response.ts";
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
		})
		.transform(({ cwd, peer, dataDir, socket }): Launch => {
			const args = peer === "local" ? ["connect", "--local"] : ["connect", "--peer", peer];
			if (dataDir) args.push("--data-dir", dataDir);
			if (socket) args.push("--socket", socket);
			return { command: "roger-acp", args, cwd };
		});
	const stdio = z
		.strictObject({
			cwd: path,
			command: z.tuple([z.string().min(1)], z.string()),
		})
		.transform(({ cwd, command: [command, ...args] }): Launch => ({ cwd, command, args }));
	const agents = z.record(z.string().regex(/^[\w.-]+$/), z.union([roger, stdio]));
	const parsed = agents.safeParse(JSON.parse(config));
	if (!parsed.success) throw new Error(`Invalid ${family.env}: ${z.prettifyError(parsed.error)}`);
	for (const [id, launch] of Object.entries(parsed.data)) registerAgent(pi, family, id, launch);
}

export function registerAgent(
	pi: ExtensionAPI,
	family: AcpFamily,
	id: string,
	launch: Launch,
	name = `${family.name} · ${id}`,
): () => void {
	let connection: AcpConnection | undefined;
	let unregister: (() => void) | undefined;
	const close = () => {
		unregister?.();
		unregister = undefined;
		connection?.close();
		connection = undefined;
	};
	const offShutdown = pi.on("session_shutdown", close);
	const offTree = pi.on("session_tree", close);
	const offSelect = pi.on("model_select", ({ model }) => {
		if (model.provider !== family.provider || model.id !== id) close();
	});

	pi.registerVirtualModel({
		provider: family.provider,
		id,
		name,
		input: ["text"],
		route({ model, reason }, ctx) {
			if (reason !== "user") throw new Error(`ACP agents cannot handle a Pi ${reason} request`);
			const { ui } = ctx;
			const sessionId = ctx.sessionManager.getSessionId();

			async function run(response: AcpResponse, messages: readonly AgentMessage[], signal?: AbortSignal) {
				const pending = messages.slice(messages.findLastIndex((m) => m.role === "assistant") + 1);
				const text = pending
					.filter((m) => m.role === "user")
					.map((m) => contentText(m.content))
					.join("\n");
				if (!text.trim()) throw new Error("ACP agents require a text prompt");
				signal?.throwIfAborted();
				if (!connection) {
					connection = new AcpConnection(family, launch);
					// SDK hosts can dispose the session without emitting session_shutdown.
					unregister = registerSessionResourceCleanup((disposed) => {
						if (disposed === undefined || disposed === sessionId) close();
					});
				}
				await connection.prompt(text, response, signal);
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
