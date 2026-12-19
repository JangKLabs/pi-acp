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

	/** Permission only lets the guest reach tools/call; Pi's real policy runs after that. */
	permission(params: RequestPermissionRequest): RequestPermissionResponse {
		if (this.turn && !this.turn.signal?.aborted && params.sessionId === this.sessionId && params.subject) {
			const subject = params.subject;
			if (RequestPermissionSubject.isToolCall(subject)) {
				// Agy eagerly imports this server as mcp_pi_<export>. Bare names can be native tools.
				const name = subject.toolCall.name;
				if (this.tools().some((tool) => name === `mcp_${PI_TOOL_SERVER}_${tool.name}`)) {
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
						supportedVersions: [MCP_PROTOCOL_VERSION],
						capabilities: { tools: {} },
						_meta: { "io.modelcontextprotocol/serverInfo": { name: PI_TOOL_SERVER, version: "1" } },
					},
				};
			case "tools/list":
				return { result: { resultType: "complete", tools: this.tools() } };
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
