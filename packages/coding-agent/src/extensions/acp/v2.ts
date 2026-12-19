/** ACPv2: correlate the inserted message with an active-to-idle transition. */
import { randomUUID } from "node:crypto";
import {
	type ClientContext,
	ContentBlock,
	client,
	IdleStateUpdate,
	McpOverAcpProvider,
	PROTOCOL_VERSION,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	RequestPermissionSubject,
	type SessionConfigOption,
	SessionUpdate,
	StateUpdate,
	type ToolCallUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { VERSION } from "../../config.ts";
import type { AcpFamily, AcpPrompt, LateAnswer } from "./connection.ts";
import { sessionTools } from "./mcp.ts";
import { withMcpOverAcpHandler } from "./mcp-over-acp.ts";
import type { AcpNativePermissions } from "./native-permissions.ts";
import { PI_TOOL_SERVER } from "./pi-tools.ts";
import type { AcpResponse } from "./response.ts";
import { openSession } from "./resume.ts";
import { AcpSessionSelectors } from "./session-options.ts";
import { AcpUsage } from "./usage.ts";

export const acpV2: AcpFamily = {
	provider: "acp",
	name: "ACP v2",
	env: "PI_ACP_AGENTS",
	envAlias: "PI_ACP2_AGENTS",
	allowLoan: true,
	connect(stream, elicitation, loan, nativePermissions) {
		let sessionId: string | undefined;
		const provider = new McpOverAcpProvider();
		let reader: SessionReader | undefined;
		const app = client({ name: "pi" })
			.onRequest("session/request_permission", ({ params, signal }) => {
				// Some harnesses omit the tool's name or arguments here and only send the call ID.
				const request = reader?.enrichPermission(params) ?? params;
				const borrowed = loan?.permission(request);
				if (borrowed?.outcome.outcome === "selected") return borrowed;
				return reader?.reviewPermission(request, signal) ?? { outcome: { outcome: "cancelled" } };
			})
			.onNotification("session/update", ({ params }) => {
				if (reader && reader.sessionId === params.sessionId) reader.receive(params.update);
			});
		if (elicitation)
			app.onRequest("elicitation/create", ({ params, signal }) => elicitation.create(params, sessionId, signal));
		const connection = withMcpOverAcpHandler(app, provider).connect(stream);
		const { agent } = connection;
		return {
			signal: connection.signal,
			closed: connection.closed,
			close: (error) => connection.close(error),
			async start(target, options) {
				const { cwd, resumeId } = target;
				const result = await agent.request(
					"initialize",
					{
						protocolVersion: PROTOCOL_VERSION,
						info: { name: "pi", version: VERSION },
						capabilities: elicitation?.capabilities ?? {},
					},
					options,
				);
				if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("The peer does not support ACPv2");
				// Negotiation stays valid without optional capabilities. Block only session/new
				// (and thus prompt) when capabilities.session is absent; never reject the connection
				// for absent quota/image/MCP/auth or other optional extensions.
				if (!result.capabilities?.session) {
					throw new Error("ACPv2 session/new unsupported: agent did not advertise capabilities.session");
				}
				const sessionCaps = result.capabilities.session;
				const imagePrompts = !!(target.sessionOptions?.images && sessionCaps.prompt?.image);
				const directories = target.sessionOptions?.additionalDirectories;
				if (directories?.length && !sessionCaps.additionalDirectories) {
					throw new Error("ACPv2 agent did not advertise capabilities.session.additionalDirectories");
				}
				const caps = sessionCaps.mcp;
				if (loan && !caps?.acp) throw new Error("Pi tool lending requires ACP2 MCP-over-ACP");
				const tools = sessionTools(
					target,
					provider,
					agent,
					{ name: "ACP v2", http: !!caps?.http, acp: !!caps?.acp },
					loan,
				);
				// Agy can expose exact tool names instead of the generic call_mcp_tool wrapper.
				const append = target.sessionOptions?.systemPromptAppend;
				// A standard append capability carries the text itself; Agy and synthesized v1 peers read
				// the Antigravity extension instead. The eager loan declaration rides along either way.
				const extension = { systemPrompt: { append } };
				const antigravity = {
					...(loan && { eagerMcpServers: [PI_TOOL_SERVER] }),
					...(append && !sessionCaps.systemPrompt && extension),
				};
				const fallback = append && !sessionCaps.systemPrompt ? extension : {};
				const setup = {
					...(directories?.length && { additionalDirectories: directories }),
					...(append &&
						sessionCaps.systemPrompt && {
							systemPrompt: { mode: "append" as const, content: [{ type: "text" as const, text: append }] },
						}),
					...(Object.keys(antigravity).length || Object.keys(fallback).length
						? { _meta: { antigravity, ...fallback } }
						: {}),
				};
				const dispose = async () => {
					reader?.stop();
					await tools.dispose();
					if (sessionId) {
						await agent.request(
							"session/close",
							{ sessionId },
							{ cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true },
						);
					}
				};
				try {
					const session = await openSession(
						resumeId,
						tools.register,
						(sessionId, mcpServers) =>
							agent.request("session/resume", { sessionId, cwd, mcpServers, ...setup }, options),
						(mcpServers) => agent.request("session/new", { cwd, mcpServers, ...setup }, options),
					);
					const id = session.sessionId;
					sessionId = id;
					loan?.bind(id);
					const selectors = new AcpSessionSelectors(agent, sessionId, session.configOptions);
					const desired = target.sessionOptions?.config;
					const levels = target.sessionOptions?.thinkingLevels;
					const configured =
						!!levels ||
						desired?.mode !== undefined ||
						desired?.thought_level !== undefined ||
						desired?.speed !== undefined;
					// Subscribe only after setup: replay and configuration snapshots are
					// not answers to the next prompt. No replayFrom cursor is requested.
					const active = new SessionReader(
						agent,
						sessionId,
						nativePermissions,
						configured ? (updated) => selectors.update(updated) : undefined,
					);
					reader = active;
					return {
						resumableId: id,
						imagePrompts,
						selectModel: (modelId, options) => selectors.selectModel(modelId, options),
						configure: configured
							? async (options, thinkingLevel) => {
									if (levels && (thinkingLevel === undefined || !levels.includes(thinkingLevel)))
										throw new Error("ACPv2 thinking level is not in this route's thinkingLevels");
									await selectors.configure(
										levels ? { ...desired, thought_level: thinkingLevel } : (desired ?? {}),
										options,
									);
								}
							: undefined,
						cancel: () => agent.notify("session/cancel", { sessionId: active.sessionId }),
						dispose,
						prompt: (prompt, response, onLate, signal) => active.prompt(prompt, response, onLate, signal),
					};
				} catch (error) {
					await dispose().catch(() => {});
					throw error;
				}
			},
		};
	},
};

/** What a harness has said about one guest tool call so far this turn, merged update by update. */
interface ToolCallFields {
	name?: string;
	title?: string;
	rawInput?: Record<string, unknown>;
	_meta?: Record<string, unknown>;
}

interface Turn {
	response: AcpResponse;
	messageId?: string;
	inserted: boolean;
	active: boolean;
	buffer: SessionUpdate[];
	nativeReview?: AbortController;
	localSignal?: AbortSignal;
	resolve: (stopReason: string | null | undefined) => void;
	reject: (error: unknown) => void;
}

/**
 * One continuous reader per session: the single consumer of session updates. During a turn
 * it projects to the response and resolves at the inserted active-to-idle transition; after
 * that it keeps applying post-idle corrections and background follow-up answers (fix 3), so
 * later updates are not dropped when the turn's stream finishes.
 */
class SessionReader {
	private readonly agent: ClientContext;
	private readonly usage = new AcpUsage();
	private readonly nativePermissions?: AcpNativePermissions;
	private readonly onConfig?: (options: SessionConfigOption[]) => void;
	readonly sessionId: string;
	private turn?: Turn;
	/** Keyed by toolCallId for the active turn only; a settled turn forgets its calls. */
	private readonly toolCalls = new Map<string, ToolCallFields>();
	private late?: (event: SessionUpdate) => void;
	private stopped = false;

	constructor(
		agent: ClientContext,
		sessionId: string,
		nativePermissions?: AcpNativePermissions,
		onConfig?: (options: SessionConfigOption[]) => void,
	) {
		this.agent = agent;
		this.sessionId = sessionId;
		this.nativePermissions = nativePermissions;
		this.onConfig = onConfig;
	}

	reviewPermission(
		params: RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<RequestPermissionResponse> | undefined {
		const turn = this.turn;
		if (
			!this.nativePermissions ||
			params.sessionId !== this.sessionId ||
			!turn?.inserted ||
			!turn.active ||
			!turn.nativeReview
		)
			return;
		const signals = [signal, turn.nativeReview.signal];
		if (turn.localSignal) signals.push(turn.localSignal);
		return this.nativePermissions.review(params, AbortSignal.any(signals));
	}

	stop(): void {
		this.stopped = true;
		this.turn?.nativeReview?.abort();
		this.turn?.reject(new Error("ACP session closed"));
		this.turn = undefined;
		this.toolCalls.clear();
		this.late = undefined;
	}

	/** Fill fields the permission request omitted from the tool call update that shares its ID. */
	enrichPermission(params: RequestPermissionRequest): RequestPermissionRequest {
		const subject = params.subject;
		if (!subject || !RequestPermissionSubject.isToolCall(subject)) return params;
		const known = this.toolCalls.get(subject.toolCall.toolCallId);
		if (!known) return params;
		const call = subject.toolCall;
		return {
			...params,
			subject: {
				...subject,
				toolCall: {
					...call,
					...(call.name === undefined && known.name !== undefined && { name: known.name }),
					...(call.title === undefined && known.title !== undefined && { title: known.title }),
					...(call.rawInput === undefined && known.rawInput !== undefined && { rawInput: known.rawInput }),
					...(call._meta === undefined && known._meta !== undefined && { _meta: known._meta }),
				},
			},
		};
	}

	receive(event: SessionUpdate): void {
		if (SessionUpdate.isConfigOptionUpdate(event)) {
			this.onConfig?.(event.configOptions);
			return;
		}
		if (SessionUpdate.isToolCallUpdate(event)) this.rememberToolCall(event);
		const turn = this.turn;
		if (SessionUpdate.isUsageUpdate(event)) {
			const message = this.usage.update(event);
			turn?.response.showUsage(message);
			return;
		}
		if (!turn) this.late?.(event);
		else if (turn.messageId === undefined) turn.buffer.push(event);
		else this.applyTurn(turn, event);
	}

	/** Trackers report one field per update; keep every field a call has shown so far. */
	private rememberToolCall(event: ToolCallUpdate): void {
		const fields = this.toolCalls.get(event.toolCallId) ?? {};
		if (typeof event.name === "string") fields.name = event.name;
		if (typeof event.title === "string") fields.title = event.title;
		const rawInput = record(event.rawInput);
		if (rawInput) fields.rawInput = { ...fields.rawInput, ...rawInput };
		const meta = record(event._meta);
		if (meta) fields._meta = { ...fields._meta, ...meta };
		this.toolCalls.set(event.toolCallId, fields);
	}

	private applyTurn(turn: Turn, event: SessionUpdate): void {
		if (SessionUpdate.isUserMessage(event) || SessionUpdate.isUserMessageChunk(event)) {
			if (event.messageId === turn.messageId) turn.inserted = true;
			return;
		}
		// Running can precede insertion. A repeated idle snapshot may include the previous
		// turn's stop reason, even after this turn's user echo.
		if (SessionUpdate.isStateUpdate(event)) {
			if (StateUpdate.isIdle(event)) {
				if (turn.inserted && turn.active) {
					this.turn = undefined;
					this.toolCalls.clear();
					turn.nativeReview?.abort();
					if (IdleStateUpdate.isError(event)) turn.reject(new Error(event.error?.message ?? "ACP agent failed"));
					else turn.resolve(event.stopReason);
					return;
				}
				turn.active = false;
			} else if (StateUpdate.isRunning(event) || StateUpdate.isRequiresAction(event)) {
				turn.active = true;
			}
		}
		// Project every update; an unseen ID creates its entity. inserted only gates idle.
		update(turn.response, event);
	}

	async prompt(
		prompt: AcpPrompt,
		response: AcpResponse,
		onLate?: LateAnswer,
		signal?: AbortSignal,
	): Promise<string | null | undefined> {
		if (this.stopped) throw new Error("ACP session closed");
		this.late = undefined;
		const { promise: done, resolve, reject } = Promise.withResolvers<string | null | undefined>();
		const turn: Turn = {
			response,
			inserted: false,
			active: false,
			buffer: [],
			nativeReview: this.nativePermissions ? new AbortController() : undefined,
			localSignal: signal,
			resolve,
			reject,
		};
		this.turn = turn;
		const params = {
			sessionId: this.sessionId,
			idempotencyKey: randomUUID(),
			prompt,
		};
		const insert = () => this.agent.request("session/prompt", params);
		void insert()
			.catch((error) => {
				// v2 request errors mean this submission wasn't inserted. Retry one internal failure,
				// not an ambiguous connection loss (the peer may have forgotten a live-only key).
				if (!(error instanceof RequestError) || error.code !== -32603 || signal?.aborted || this.stopped)
					throw error;
				return insert();
			})
			.then(({ messageId }) => {
				if (this.turn !== turn) return;
				turn.messageId = messageId;
				for (const event of turn.buffer) {
					if (this.turn !== turn) break;
					this.applyTurn(turn, event);
				}
				turn.buffer = [];
			})
			.catch(reject);
		try {
			const stopReason = await done;
			// Keep reading post-idle output for this session until the next prompt or close.
			if (onLate && !this.stopped) this.late = lateSink(onLate);
			return stopReason;
		} finally {
			if (this.turn === turn) this.turn = undefined;
			this.toolCalls.clear();
			turn.nativeReview?.abort();
		}
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Accumulate post-idle public answer text and surface it on the next idle boundary. */
function lateSink(onLate: LateAnswer): (event: SessionUpdate) => void {
	let text = "";
	return (event) => {
		if (SessionUpdate.isStateUpdate(event)) {
			if (StateUpdate.isIdle(event)) {
				if (text.trim()) onLate(text);
				text = "";
			}
			return;
		}
		if (SessionUpdate.isAgentMessageChunk(event)) {
			if (ContentBlock.isText(event.content)) text += event.content.text;
		} else if (SessionUpdate.isAgentMessage(event)) {
			text =
				event.content
					?.filter(ContentBlock.isText)
					.map((c) => c.text)
					.join("") ?? "";
		}
	};
}

function update(response: AcpResponse, event: SessionUpdate): void {
	if (SessionUpdate.isToolCallUpdate(event)) {
		response.remoteTool();
	} else if (SessionUpdate.isAgentMessageChunk(event) || SessionUpdate.isAgentThoughtChunk(event)) {
		if (!ContentBlock.isText(event.content)) return;
		const kind = event.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
		response.write(event.messageId, kind, event.content.text, "append");
	} else if (SessionUpdate.isAgentMessage(event) || SessionUpdate.isAgentThought(event)) {
		if (event.content === undefined) return;
		const kind = event.sessionUpdate === "agent_message" ? "text" : "thinking";
		const value =
			event.content
				?.filter(ContentBlock.isText)
				.map((c) => c.text)
				.join("") ?? "";
		response.write(event.messageId, kind, value, "replace");
	}
}
