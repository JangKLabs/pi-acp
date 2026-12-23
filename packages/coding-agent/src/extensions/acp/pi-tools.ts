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
import type { ExtensionAPI, ToolResultEvent } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { createCodemodeSection } from "../codemode/tool.ts";
import { TOOL_SEARCH_TOOL_NAME } from "../tool-search/tool.ts";
import { attribution } from "./observation.ts";
import type { AcpResponse } from "./response.ts";

export const PI_TOOL_SERVER = "pi";
/** Lends every active Pi tool that does not itself reach other tools. */
export const ALL_TOOLS = "*";
const CODEMODE = "codemode";
const TOOL_SEARCH = TOOL_SEARCH_TOOL_NAME;
/** Lending is on by default for ACP2 routes: every active tool and codemode. */
export const DEFAULT_LENT_TOOLS: readonly string[] = [ALL_TOOLS, CODEMODE];

const callParams = z.object({ name: z.string(), arguments: z.record(z.string(), z.json()).optional() });
const runningBash = z.object({ status: z.literal("running"), job_id: z.string().regex(/^bg-[0-9a-f]{8}$/) });

/**
 * A copy of a tool schema for the pinned listing: JSON when the schema serializes, a structural
 * clone when it does not (a schema that references itself), and the live object only when even
 * that fails, so a listing never fails on an unusual schema.
 */
function wireSchema(parameters: unknown): Record<string, unknown> {
	try {
		return JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
	} catch {
		try {
			return structuredClone(parameters) as Record<string, unknown>;
		} catch {
			return parameters as Record<string, unknown>;
		}
	}
}

interface Parked {
	id: string;
	backgroundJobId?: string;
	/** Resolves when Pi's own part of the call is over, which can be after the donor was answered. */
	over: Promise<void>;
	settle: (result?: McpOutcome) => void;
}

interface Turn {
	response: AcpResponse;
	signal?: AbortSignal;
	abort: () => void;
	onAbort: () => void;
	pending?: Parked;
	tail: Promise<void>;
	queuedCancels: Set<() => void>;
}

/** A loan is scoped to one connection, the selected Pi session, and its foreground turn. */
export interface LoanServers {
	/** Named global HTTP MCP servers the route opted in (target.mcp). */
	mcp?: string[];
	/** Named MCP providers the route opted in to reach over ACP (target.mcpOverAcp). */
	mcpOverAcp?: string[];
}

export class PiToolLoan {
	private readonly names: ReadonlySet<string>;
	private readonly servers: ReadonlySet<string>;
	private readonly pi: Pick<
		ExtensionAPI,
		"getActiveTools" | "getAllTools" | "setToolCallScope" | "getPendingNamespaces" | "getSettings"
	>;
	private sessionId?: string;
	/** Sub-agents that the donor announced in the bound session. Their calls run in the host like its own. */
	private readonly children = new Set<string>();
	private serverId?: string;
	/** First tools/list snapshot for the bound session; kept pinned so late tools and
	 *  tool_search activations cannot mutate donor-declared MCP listings mid-session. */
	private listedTools?: { name: string; description: string; inputSchema: Record<string, unknown> }[];

	private turn?: Turn;
	private yielded?: Pick<Turn, "signal" | "response">;

	constructor(pi: PiToolLoan["pi"], names: string[], servers: LoanServers = {}) {
		this.pi = pi;
		this.names = new Set(names);
		this.servers = new Set([...(servers.mcp ?? []), ...(servers.mcpOverAcp ?? [])]);
	}

	register(id: string): void {
		this.serverId = id;
	}

	bind(sessionId: string): void {
		// A snapshot taken before bind() stays: replacing it here would make the next listing differ
		// from one the donor may already have rendered.
		if (this.sessionId !== undefined && this.sessionId !== sessionId) {
			this.listedTools = undefined;
			this.children.clear();
		}
		this.sessionId = sessionId;
	}

	adopt(childSessionId: string): void {
		this.children.add(childSessionId);
	}

	begin(response: AcpResponse, signal: AbortSignal | undefined, abort: () => void): void {
		if (this.turn) throw new Error("Previous ACP Pi tool loan turn is still settling");
		signal?.throwIfAborted();
		this.yielded = undefined;
		const turn: Turn = {
			response,
			signal,
			abort,
			tail: Promise.resolve(),
			queuedCancels: new Set(),
			onAbort: () => {
				for (const cancel of turn.queuedCancels) cancel();
				turn.pending?.settle();
			},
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

	/** Whether `toolCallId` is a lent call parked in the active turn (a codemode script of this route). */
	isActiveLoanCall(toolCallId: string): boolean {
		return this.turn?.pending?.id === toolCallId && !this.turn.signal?.aborted;
	}

	/**
	 * What a lent codemode script may call: never codemode itself; a Pi tool only when lent (or active
	 * under "*"); an MCP tool only when its server is opted in for this route or the tool is lent by name,
	 * while "*" includes the namespaces Pi itself exposes.
	 */
	allowsNestedTool(tool: { name: string; namespace?: { name: string } }, active: ReadonlySet<string>): boolean {
		if (tool.name === CODEMODE) return false;
		const server = tool.namespace?.name;
		if (server !== undefined) return this.unrestricted || this.servers.has(server) || this.names.has(tool.name);
		return active.has(tool.name) && (this.unrestricted || this.names.has(tool.name));
	}

	private get unrestricted(): boolean {
		return this.names.has(ALL_TOOLS);
	}

	/** The nested-call guard for tool_call events of this route: by tool name, against Pi's registry. */
	allowsNestedToolName(name: string): boolean {
		const tool = this.pi.getAllTools().find((entry) => entry.name === name);
		return !!tool && this.allowsNestedTool(tool, new Set(this.pi.getActiveTools()));
	}

	private scopeCall(toolCallId: string, tool: string, signal: AbortSignal): void {
		if (tool !== CODEMODE) {
			this.pi.setToolCallScope?.(toolCallId, { signal });
			return;
		}
		const active = new Set(this.pi.getActiveTools());
		this.pi.setToolCallScope?.(toolCallId, {
			signal,
			tool: ({ name }, namespace) => this.allowsNestedTool({ name, namespace }, active),
			namespace: (name) => this.unrestricted || this.servers.has(name),
		});
	}

	/**
	 * Only Roger's attribution of the request to this server's named, lent tool answers itself, and only
	 * to let the call reach Pi's tool policy. A server-wide approval names no action and is not consent.
	 */
	permission(params: RequestPermissionRequest): RequestPermissionResponse {
		if (this.turn && !this.turn.signal?.aborted && params.sessionId === this.sessionId && params.subject) {
			const subject = params.subject;
			if (RequestPermissionSubject.isToolCall(subject)) {
				const attributed = attribution.safeParse(subject.toolCall._meta?.["roger/mcp"]).data;
				const toolName = attributed?.toolName;
				if (
					attributed?.scope === "tool" &&
					attributed.serverName === PI_TOOL_SERVER &&
					attributed.serverId === this.serverId &&
					typeof toolName === "string" &&
					this.activeTools().some((tool) => tool.name === toolName)
				) {
					const option = params.options.find((choice) => choice.kind === "allow_once");
					if (option && params.options.filter((o) => o.optionId === option.optionId).length === 1)
						return { outcome: { outcome: "selected", optionId: option.optionId } };
				}
			}
		}
		return { outcome: { outcome: "cancelled" } };
	}

	/** The tool-result event has structured output; the transcript only keeps display content. */
	captureBackgroundJob(event: ToolResultEvent): void {
		const pending = this.turn?.pending;
		if (!pending || pending.id !== event.toolCallId || event.toolName !== "bash" || event.isError) return;
		pending.backgroundJobId = runningBash.safeParse(event.structuredContent).data?.job_id;
	}

	continue(messages: readonly AgentMessage[]): AcpResponse["stream"] {
		const turn = this.turn;
		const pending = turn?.pending;
		if (!turn || !pending) throw new Error("No ACP Pi tool call is waiting for a result");
		const result = messages.findLast((message) => message.role === "toolResult" && message.toolCallId === pending.id);
		if (result?.role !== "toolResult") throw new Error("Missing result for the lent Pi tool call");
		const stream = turn.response.stream;
		pending.settle({
			result: {
				resultType: "complete",
				content: result.content,
				isError: result.isError,
				...(!result.isError &&
					pending.backgroundJobId && {
						_meta: { "roger/backgroundJob": { id: pending.backgroundJobId, delivery: "follow_up" } },
					}),
			},
		});
		return stream;
	}

	readonly handle: McpRequestHandler = async ({
		method,
		params,
		sessionId,
		signal,
		toolCallId,
		serverId,
		requestId,
	}) => {
		switch (method) {
			case "server/discover":
				return {
					result: {
						resultType: "complete",
						// Strict MCP 2026-07-28 clients reject a listing without explicit cache scope.
						cacheScope: "private",
						ttlMs: 0,
						supportedVersions: [MCP_PROTOCOL_VERSION],
						capabilities: { tools: {} },
						_meta: { "io.modelcontextprotocol/serverInfo": { name: PI_TOOL_SERVER, version: "1" } },
					},
				};
			case "tools/list":
				this.listedTools ??= this.activeTools().map((tool) => ({
					name: tool.name,
					description: this.describe(tool),
					inputSchema: wireSchema(tool.parameters),
				}));
				return {
					result: {
						resultType: "complete",
						cacheScope: "private",
						ttlMs: 0,
						tools: this.listedTools,
					},
				};
			case "tools/call": {
				const input = callParams.safeParse(params);
				const turn = this.turn;
				// The local HTTP bridge may omit attribution. The server registration and single
				// foreground turn bind the call; reject any explicit contradictory attribution.
				const ours = sessionId === undefined || sessionId === this.sessionId || this.children.has(sessionId);
				if (!turn || turn.signal?.aborted || !ours) {
					return { error: { code: -32602, message: "No active Pi tool loan for this session" } };
				}
				if (!input.success || !this.activeTools().some((tool) => tool.name === input.data.name)) {
					return { error: { code: -32602, message: "Tool is not active in this Pi loan" } };
				}
				if (signal.aborted) throw RequestError.requestCancelled();
				const previous = turn.tail;
				const slot = Promise.withResolvers<void>();
				turn.tail = slot.promise;
				const waiting = Promise.withResolvers<never>();
				const cancelWaiting = () => waiting.reject(RequestError.requestCancelled());
				turn.queuedCancels.add(cancelWaiting);
				signal.addEventListener("abort", cancelWaiting, { once: true });
				try {
					try {
						await Promise.race([previous, waiting.promise]);
						if (signal.aborted || turn.signal?.aborted || this.turn !== turn)
							throw RequestError.requestCancelled();
					} finally {
						turn.queuedCancels.delete(cancelWaiting);
						signal.removeEventListener("abort", cancelWaiting);
					}
					return await this.yieldCall(turn, input.data, { signal, toolCallId, sessionId, serverId, requestId });
				} finally {
					// A cancelled waiter cannot let its successor overtake the active call, nor can a call
					// that the donor gave up on while Pi is still ending it.
					void previous.then(() => (this.turn === turn ? turn.pending?.over : undefined)).then(slot.resolve);
				}
			}
			default:
				return { error: { code: -32601, message: "Method not supported by the Pi tool loan" } };
		}
	};

	private async yieldCall(
		turn: Turn,
		input: z.infer<typeof callParams>,
		{
			signal,
			toolCallId,
			sessionId,
			serverId,
			requestId,
		}: Pick<Parameters<McpRequestHandler>[0], "signal" | "toolCallId" | "sessionId" | "serverId" | "requestId">,
	): Promise<McpOutcome> {
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<McpOutcome>();
		const over = Promise.withResolvers<void>();
		const stop = new AbortController();
		const began = Date.now();
		const clear = () => {
			if (turn.pending !== parked) return;
			turn.pending = undefined;
			signal.removeEventListener("abort", cancel);
			this.pi.setToolCallScope?.(id, undefined);
			over.resolve();
		};
		const parked: Parked = {
			id,
			over: over.promise,
			settle: (result) => {
				if (turn.pending !== parked) return;
				clear();
				if (result) resolve(result);
				else reject(RequestError.requestCancelled());
			},
		};
		// The donor gave up on this call, not on the work. Answer it now and stop only this tool; the
		// call stays parked until Pi continues, so the donor's stream has a place to go on.
		const cancel = () => {
			if (turn.signal?.aborted) return parked.settle();
			reject(RequestError.requestCancelled());
			const seconds = Math.round((Date.now() - began) / 1000);
			stop.abort(new Error(`The agent stopped waiting for this call after ${seconds} s.`));
		};
		turn.pending = parked;
		signal.addEventListener("abort", cancel, { once: true });
		try {
			this.scopeCall(id, input.name, stop.signal);
			if (toolCallId && sessionId === this.sessionId && serverId === this.serverId)
				turn.response.observations.link(toolCallId, { serverId, requestId, name: input.name, id });
			turn.response.yieldTool({
				type: "toolCall",
				id,
				name: input.name,
				arguments: input.arguments ?? {},
			});
			this.yielded = { signal: turn.signal, response: turn.response };
			return await promise;
		} catch (error) {
			if (!stop.signal.aborted) clear();
			throw error;
		}
	}

	private activeTools() {
		const active = new Set(this.pi.getActiveTools());
		return this.pi.getAllTools().filter(
			(tool) =>
				(this.names.has(ALL_TOOLS) || this.names.has(tool.name)) &&
				active.has(tool.name) &&
				// The two discovery surfaces ride along like codemode: deferred exposure relies on
				// tool_search, and codemode scripts carry their own searchTools() inside Pi.
				(!tool.reachesTools || tool.name === CODEMODE || tool.name === TOOL_SEARCH),
		);
	}

	private describe(tool: { name: string; description: string }): string {
		if (tool.name !== CODEMODE) return tool.description;
		const active = new Set(this.pi.getActiveTools());
		const tools = this.pi.getAllTools().filter((entry) => this.allowsNestedTool(entry, active));
		const pending = this.pi
			.getPendingNamespaces()
			.filter((p) => this.unrestricted || this.servers.has(p.namespace.name));
		// "only" includes active direct tools in the section even when Pi also declares them separately.
		const section = createCodemodeSection(
			tools,
			pending,
			active,
			"only",
			this.pi.getSettings().codemode?.inlineBudget ?? SETTINGS_DEFAULTS.codemode.inlineBudget,
		);
		return section ? `${tool.description}\n\n${section}` : tool.description;
	}
}
