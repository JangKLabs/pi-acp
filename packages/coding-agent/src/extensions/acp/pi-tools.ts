/** Lend selected Pi tools through the existing agent loop, not through a second executor. */
import { randomUUID } from "node:crypto";
import {
	MCP_PROTOCOL_VERSION,
	type McpOutcome,
	type McpRequestHandler,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	RequestPermissionSubject,
	type ToolCallUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import * as z from "zod/v4";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import type { AcpResponse } from "./response.ts";

export const PI_TOOL_SERVER = "pi";

const callParams = z.object({ name: z.string(), arguments: z.record(z.string(), z.json()).optional() });

interface Parked {
	id: string;
	settle: (result?: McpOutcome) => void;
}

interface Turn {
	response: AcpResponse;
	signal?: AbortSignal;
	abort: () => void;
	onAbort: () => void;
	pending?: Parked;
}

/** A loan is scoped to one connection, the selected Pi session, and its foreground turn. */
export class PiToolLoan {
	private readonly names: ReadonlySet<string>;
	private readonly pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">;
	private sessionId?: string;
	private turn?: Turn;
	private yielded?: Pick<Turn, "signal" | "response">;

	constructor(pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">, names: string[]) {
		this.pi = pi;
		this.names = new Set(names);
	}

	bind(sessionId: string): void {
		this.sessionId = sessionId;
	}

	begin(response: AcpResponse, signal: AbortSignal | undefined, abort: () => void): void {
		if (this.turn) throw new Error("Previous ACP Pi tool loan turn is still settling");
		signal?.throwIfAborted();
		this.yielded = undefined;
		const turn: Turn = {
			response,
			signal,
			abort,
			onAbort: () => turn.pending?.settle(),
		};
		this.turn = turn;
		signal?.addEventListener("abort", turn.onAbort, { once: true });
	}

	finish(): void {
		const turn = this.turn;
		if (!turn) return;
		this.turn = undefined;
		turn.signal?.removeEventListener("abort", turn.onAbort);
		turn.onAbort();
	}

	cancelPending(response: AcpResponse): void {
		const turn = this.turn;
		if (turn?.response === response && turn.pending && !turn.signal?.aborted) turn.abort();
	}

	cancelledStream(signal?: AbortSignal): AcpResponse["stream"] | undefined {
		// The MCP request can settle before Pi reaches its tool continuation. Read the original
		// terminal response there, even though the loan no longer accepts calls for that turn.
		if (signal?.aborted && this.yielded?.signal === signal) return this.yielded.response.stream;
	}

	get awaitingResult(): boolean {
		return this.turn?.pending !== undefined;
	}

	/**
	 * Permission only lets the guest reach tools/call; Pi's real policy runs after that.
	 * A bare tool name never matches: a guest-native tool called "read" is not a lent Pi tool.
	 */
	permission(params: RequestPermissionRequest): RequestPermissionResponse {
		if (this.turn && !this.turn.signal?.aborted && params.sessionId === this.sessionId && params.subject) {
			const subject = params.subject;
			if (RequestPermissionSubject.isToolCall(subject)) {
				const names = new Set(this.tools().map((tool) => tool.name));
				if (lentToolName(subject.toolCall, params._meta, names)) {
					const option = params.options.find((choice) => choice.kind === "allow_once");
					if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
				}
			}
		}
		return { outcome: { outcome: "cancelled" } };
	}

	continue(messages: readonly AgentMessage[]): AcpResponse["stream"] {
		const turn = this.turn;
		const pending = turn?.pending;
		if (!turn || !pending) throw new Error("No ACP Pi tool call is waiting for a result");
		const result = messages.findLast((message) => message.role === "toolResult" && message.toolCallId === pending.id);
		if (result?.role !== "toolResult") throw new Error("Missing result for the lent Pi tool call");
		const stream = turn.response.stream;
		pending.settle({ result: { resultType: "complete", content: result.content, isError: result.isError } });
		return stream;
	}

	readonly handle: McpRequestHandler = async ({ method, params, sessionId, signal }) => {
		switch (method) {
			case "server/discover":
				return {
					result: {
						resultType: "complete",
						// Strict MCP 2026-07-28 clients (Codex) reject a listing without explicit cache scope.
						cacheScope: "private",
						ttlMs: 0,
						supportedVersions: [MCP_PROTOCOL_VERSION],
						capabilities: { tools: {} },
						_meta: { "io.modelcontextprotocol/serverInfo": { name: PI_TOOL_SERVER, version: "1" } },
					},
				};
			case "tools/list":
				return { result: { resultType: "complete", cacheScope: "private", ttlMs: 0, tools: this.tools() } };
			case "tools/call": {
				const input = callParams.safeParse(params);
				const turn = this.turn;
				// The local HTTP bridge may omit attribution. The server registration and single
				// foreground turn bind the call; reject any explicit contradictory attribution.
				if (!turn || turn.signal?.aborted || (sessionId !== undefined && sessionId !== this.sessionId)) {
					return { error: { code: -32602, message: "No active Pi tool loan for this session" } };
				}
				if (!input.success || !this.tools().some((tool) => tool.name === input.data.name)) {
					return { error: { code: -32602, message: "Tool is not active in this Pi loan" } };
				}
				if (turn.pending) return { error: { code: -32004, message: "A Pi tool call is already in progress" } };
				signal.throwIfAborted();
				const id = randomUUID();
				const { promise, resolve, reject } = Promise.withResolvers<McpOutcome>();
				const clear = () => {
					if (turn.pending !== parked) return;
					turn.pending = undefined;
					signal.removeEventListener("abort", cancel);
				};
				const parked: Parked = {
					id,
					settle: (result) => {
						if (turn.pending !== parked) return;
						clear();
						if (result) resolve(result);
						else reject(RequestError.requestCancelled());
					},
				};
				const cancel = () => {
					parked.settle();
					if (!turn.signal?.aborted) turn.abort();
				};
				turn.pending = parked;
				signal.addEventListener("abort", cancel, { once: true });
				try {
					turn.response.yieldTool({
						type: "toolCall",
						id,
						name: input.data.name,
						arguments: input.data.arguments ?? {},
					});
					this.yielded = { signal: turn.signal, response: turn.response };
					return await promise;
				} finally {
					clear();
				}
			}
			default:
				return { error: { code: -32601, message: "Method not supported by the Pi tool loan" } };
		}
	};

	private tools() {
		const active = new Set(this.pi.getActiveTools());
		return this.pi
			.getAllTools()
			.filter((tool) => this.names.has(tool.name) && active.has(tool.name) && !tool.reachesTools)
			.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters }));
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The lent tool a permission request names, under every harness convention for an MCP tool:
 * eager `mcp_pi_<tool>` (Agy), `mcp__pi__<tool>` (Claude, in name, `_meta.claudeCode.toolName` or title),
 * `pi/<tool>` and `pi:<tool>`, and Codex's server-scoped MCP approval. Only a server-qualified name counts.
 */
export function lentToolName(
	call: ToolCallUpdate,
	requestMeta: unknown,
	names: ReadonlySet<string>,
): string | undefined {
	const meta = record(call._meta);
	const claude = record(meta?.claudeCode);
	const candidates = [call.name, claude?.toolName, call.title].filter((c): c is string => typeof c === "string");
	for (const candidate of candidates) {
		for (const name of names) {
			if (
				candidate === `mcp_${PI_TOOL_SERVER}_${name}` ||
				candidate === `mcp__${PI_TOOL_SERVER}__${name}` ||
				candidate === `${PI_TOOL_SERVER}/${name}` ||
				candidate === `${PI_TOOL_SERVER}:${name}`
			)
				return name;
		}
	}
	const request = record(requestMeta);
	if (request?.is_mcp_tool_approval !== true) return;
	const input = record(call.rawInput);
	if (input?.serverName !== PI_TOOL_SERVER) return;
	// Scoped to this server: a named tool must itself be lent; only an approval that names no tool
	// covers whatever is lent. handle() still checks each tools/call against the active allowlist.
	if (input.toolName !== undefined)
		return typeof input.toolName === "string" && names.has(input.toolName) ? input.toolName : undefined;
	return names.values().next().value;
}
