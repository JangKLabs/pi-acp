/** A remote session advances in place, unlike Pi's branchable transcript. */
import { createHash } from "node:crypto";
import { RequestError } from "@agentclientprotocol/sdk";
import type { UserMessage } from "@earendil-works/pi-ai";
import * as z from "zod/v4";
import { serializeConversation } from "../../core/compaction/utils.ts";
import { convertToLlm, isInsertedUserInput } from "../../core/messages.ts";
import type { ReadonlySessionManager, SessionEntry } from "../../core/session-manager.ts";
import type { AcpFamily, AcpSessionOptions, Launch } from "./connection.ts";
import type { sessionTools } from "./mcp.ts";

export const ACP_SESSION = "acp.session";

/** Written before each prompt. Without a later checkpoint, the remote may hold input Pi never saw answered. */
const dispatch = z.object({ route: z.string(), endpoint: z.string() });

const checkpoint = z.object({
	local: z.string(),
	route: z.string(),
	endpoint: z.string().optional(),
	remote: z.string().min(1),
});

function sessionOptionKey(options?: AcpSessionOptions): string[] | undefined {
	const values = [
		options?.config?.mode ?? "",
		options?.config?.thought_level ?? "",
		options?.config?.speed === undefined ? "" : String(options.config.speed),
		options?.systemPromptAppend ?? "",
		...(options?.additionalDirectories ?? []),
		...(options?.thinkingLevels ?? []),
		...(options?.images === false ? ["no-images"] : options?.images ? ["images"] : []),
	];
	return values.some(Boolean) ? values : undefined;
}

/** Bind the id to the launch without copying command arguments or MCP credentials into Pi's log. */
export function routeKey(family: AcpFamily, id: string, launch: Launch): string {
	const digest = createHash("sha256");
	const sessionOptions = sessionOptionKey(launch.sessionOptions);
	for (const group of [
		[family.name, family.provider, id, launch.cwd, launch.command, launch.modelId ?? ""],
		launch.args,
		launch.mcp ?? [],
		launch.mcpOverAcp ?? [],
		...((launch.piTools ?? launch.defaultPiTools) ? [launch.piTools ?? launch.defaultPiTools ?? []] : []),
		...(launch.piNativePermissions?.length ? [["piNativePermissions"], launch.piNativePermissions] : []),
		...(launch.toolPolicy?.deny.length ? [["toolPolicy"], launch.toolPolicy.deny] : []),
		...(launch.elicitation ? [["elicitation"], launch.elicitation] : []),
		...(sessionOptions ? [["sessionOptions"], sessionOptions] : []),
	]) {
		digest.update(`${group.length}:`);
		for (const item of group) digest.update(`${item.length}:`).update(item);
	}
	return digest.digest("hex");
}

/** Routing and tool grants identify an endpoint; a selectable model does not. */
export function endpointKey(family: AcpFamily, id: string, launch: Launch): string {
	if (
		!launch.modelId ||
		launch.piTools?.length ||
		launch.piNativePermissions?.length ||
		sessionOptionKey(launch.sessionOptions)
	)
		return routeKey(family, id, launch);
	return routeKey(family, "", { ...launch, args: launch.endpointArgs ?? launch.args, modelId: undefined });
}

function isBoundary(entry: SessionEntry): boolean {
	return (
		(entry.type === "custom" && entry.customType === ACP_SESSION) ||
		(entry.type === "message" && entry.message.role === "assistant")
	);
}

function userInputTail(manager: ReadonlySessionManager): UserMessage[] {
	const tail: UserMessage[] = [];
	let entry = manager.getLeafEntry();
	while (entry && !isBoundary(entry)) {
		if (entry.type === "message" && entry.message.role === "user") tail.push(entry.message);
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	return tail.reverse();
}

export function unsentUserCount(manager: ReadonlySessionManager): number {
	return userInputTail(manager).filter((message) => !isInsertedUserInput(message)).length;
}

/** Match the entire post-dispatch suffix before excluding acknowledged steering. */
export function unsentUserInputs(manager: ReadonlySessionManager, pending: readonly UserMessage[]): UserMessage[] {
	const tail = userInputTail(manager);
	const projected = pending.slice(Math.max(0, pending.length - tail.length));
	if (!tail.some(isInsertedUserInput)) return projected;
	// Context hooks can replace messages, including dropping the stored marker. A mixed
	// timestamp cannot distinguish an ordinary input from a reordered insertion.
	const inserted = new Set(tail.filter(isInsertedUserInput).map((m) => m.timestamp));
	if (
		tail.length !== projected.length ||
		tail.some(
			(message, i) =>
				message.timestamp !== projected[i].timestamp ||
				(!isInsertedUserInput(message) && inserted.has(message.timestamp)),
		)
	)
		throw new Error("ACP input history changed around an acknowledged instruction; no prompt sent");
	return projected.filter((_, i) => !isInsertedUserInput(tail[i]));
}

/** A native reply does not advance the remote. A dispatch without a settlement
 * invalidates the old checkpoint of the agent it was sent to, not of others;
 * a sibling's later checkpoint cannot be rewound. */
export function resumeCheckpoint(manager: ReadonlySessionManager, route: string, endpoint: string) {
	const entries = manager.getEntries();
	let settledElsewhere = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== ACP_SESSION) continue;
		const saved = checkpoint.safeParse(entry.data);
		if (!saved.success) {
			const sent = dispatch.safeParse(entry.data);
			// Older sessions wrote null, which names no agent. Turns do not overlap, so a null belongs
			// to the checkpoint right after it; without one, any agent may have received the prompt.
			const elsewhere = sent.success
				? sent.data.route !== route && sent.data.endpoint !== endpoint
				: settledElsewhere;
			if (!elsewhere) return;
			settledElsewhere = false;
			continue;
		}
		if (saved.data.route !== route && saved.data.endpoint !== endpoint) {
			settledElsewhere = true;
			continue;
		}
		if (saved.data.local !== manager.getSessionId() || !manager.getBranch().some((e) => e.id === entry.id)) return;
		return { remote: saved.data.remote, watermark: entry.id };
	}
}

export function resumeId(manager: ReadonlySessionManager, route: string, endpoint: string) {
	return resumeCheckpoint(manager, route, endpoint)?.remote;
}

/** Use branch order for the cursor, projection order for the text: a new
 * compaction summary precedes retained messages even though it was written later.
 * Replies that did not come from `reader` are marked, so it does not claim them. */
export function unseenHistory(
	manager: ReadonlySessionManager,
	watermark?: string,
	reader?: { provider: string; model: string },
): string {
	const branch = manager.getBranch();
	const unseen = new Set<string>();
	const watermarkIdx = branch.findIndex((entry) => entry.id === watermark);
	const pending: string[] = [];
	let started = false;
	let completed = false;
	for (const entry of branch.slice(watermarkIdx + 1)) {
		// A dispatch or intermediate tool entry can survive a crash before the reply.
		if (entry.type === "custom" && entry.customType === ACP_SESSION && !checkpoint.safeParse(entry.data).success)
			started = true;
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "user") {
				// A confirmed insertion belongs to the primary turn, not a new request.
				if (!isInsertedUserInput(message)) {
					if (started) pending.length = 0;
					started = false;
				}
				pending.push(entry.id);
			} else if (message.role === "toolResult") {
				started = true;
				if (pending.length) pending.push(entry.id);
			} else if (message.role === "assistant") {
				const { stopReason } = message;
				if (stopReason !== "error" && stopReason !== "aborted") {
					// The agent loop executes tool-call blocks even if the provider reports `stop`.
					if (
						(stopReason !== "stop" && stopReason !== "length") ||
						message.content.some((block) => block.type === "toolCall")
					) {
						started = true;
						if (pending.length) pending.push(entry.id);
						continue;
					}
					if (pending.length) {
						for (const id of pending) unseen.add(id);
						unseen.add(entry.id);
						completed = true;
					}
				}
				pending.length = 0;
				started = false;
			}
		} else if (entry.type === "branch_summary" || (entry.type === "compaction" && (watermarkIdx < 0 || completed))) {
			unseen.add(entry.id);
		}
	}
	const messages = manager
		.buildSessionProjection()
		.entries.flatMap(({ sourceEntry, messages }) => (unseen.has(sourceEntry.id) ? messages : []));
	// A handoff carries the projected results, not the shorter excerpts used for summaries.
	return serializeConversation(convertToLlm(messages), Number.POSITIVE_INFINITY, ({ provider, model }) =>
		!reader || (provider === reader.provider && model === reader.model)
			? "Assistant"
			: `Another agent, ${provider}/${model}`,
	);
}

type Register = ReturnType<typeof sessionTools>["register"];
type Servers = Awaited<ReturnType<Register>>;

/** Only an unknown session during setup permits session/new. A prompt is never retried. */
export async function openSession<T>(
	id: string | undefined,
	register: Register,
	resume: (id: string, servers: Servers) => Promise<T>,
	create: (servers: Servers) => Promise<T & { sessionId: string }>,
): Promise<T & { sessionId: string; resumed: boolean }> {
	// A rejected resume consumed the first declaration, so its replacement setup asks for a fresh one.
	let fresh = false;
	if (id) {
		const servers = await register();
		try {
			return { ...(await resume(id, servers)), sessionId: id, resumed: true };
		} catch (error) {
			if (!(error instanceof RequestError) || error.code !== -32002) throw error;
			const data = error.data;
			if (!data || typeof data !== "object" || !("sessionId" in data) || data.sessionId !== id) throw error;
			fresh = true;
		}
	}
	return { ...(await create(await register({ fresh }))), resumed: false };
}
