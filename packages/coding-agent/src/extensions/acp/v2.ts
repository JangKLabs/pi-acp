/** ACPv2: correlate the inserted message with an active-to-idle transition. */
import {
	type ActiveSession,
	ContentBlock,
	client,
	IdleStateUpdate,
	McpOverAcpProvider,
	type McpServerRegistration,
	PROTOCOL_VERSION,
	SessionConfigOption,
	SessionUpdate,
	StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { VERSION } from "../../config.ts";
import type { AcpFamily, LateAnswer } from "./connection.ts";
import { resolveAcpHttpMcp } from "./mcp.ts";
import { type AcpMcpBackend, acpMcpHandler, buildAcpMcpBackend, withMcpOverAcpHandler } from "./mcp-over-acp.ts";
import type { AcpResponse } from "./response.ts";

export const acpV2: AcpFamily = {
	provider: "acp",
	name: "ACP v2",
	env: "PI_ACP_AGENTS",
	connect(stream) {
		const provider = new McpOverAcpProvider();
		const connection = withMcpOverAcpHandler(
			client({ name: "pi" }).onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } })),
			provider,
		).connect(stream);
		const { agent } = connection;
		return {
			close: (error) => connection.close(error),
			async start({ cwd, modelId, mcp, mcpOverAcp, notify }, options) {
				const result = await agent.request(
					"initialize",
					{
						protocolVersion: PROTOCOL_VERSION,
						info: { name: "pi", version: VERSION },
						capabilities: {},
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
				// Delegate only explicitly opted-in named HTTP MCP entries, gated on session.mcp.http.
				const httpMcp = mcp?.length ? resolveAcpHttpMcp(mcp, cwd) : { servers: [], skipped: [] };
				const httpCapable = !!result.capabilities?.session?.mcp?.http;
				if (httpMcp.servers.length && !httpCapable) {
					notify?.(
						`ACP v2 agent does not advertise HTTP MCP; tools unavailable: ${httpMcp.servers.map((s) => s.name).join(", ")}`,
					);
				}
				for (const skip of httpMcp.skipped) notify?.(`ACP MCP "${skip.name}" skipped: ${skip.reason}`);
				let builder = agent.buildSession(cwd);
				if (httpCapable) for (const server of httpMcp.servers) builder = builder.withMcpServer(server);
				// type:acp provider: handshake-conditional + named opt-in. Missing either skips registration
				// (not a connection failure). Genuine @mcp/server backend bridging the named providers.
				const acpCapable = !!(result.capabilities?.session?.mcp as { acp?: unknown } | undefined)?.acp;
				let acpBackend: AcpMcpBackend | undefined;
				let acpRegistration: McpServerRegistration | undefined;
				if (acpCapable && mcpOverAcp?.length) {
					acpBackend = await buildAcpMcpBackend(mcpOverAcp, cwd);
					acpRegistration = provider.registerServer(connection.agent, {
						name: "pi-acp",
						handler: acpMcpHandler(acpBackend.server),
					});
					// type:acp is an unstable variant the stable McpServer type does not model; the wire accepts it.
					builder = builder.withMcpServer(
						acpRegistration.declaration as unknown as Parameters<typeof builder.withMcpServer>[0],
					);
				}
				let session: ActiveSession;
				try {
					session = await builder.start(options);
					if (modelId) {
						const selector = session.configOptions?.find((o) => (o.category ?? o.configId) === "model");
						if (!selector || !SessionConfigOption.isSelect(selector)) {
							throw new Error("ACPv2 agent did not provide a model selector");
						}
						if (selector.currentValue !== modelId) {
							const { configId } = selector;
							const { configOptions } = await session.setConfigOption(
								{ configId, type: "id", value: modelId },
								options,
							);
							if (
								!configOptions.some(
									(o) =>
										o.configId === configId && SessionConfigOption.isSelect(o) && o.currentValue === modelId,
								)
							) {
								throw new Error(`ACPv2 agent did not select ${modelId}`);
							}
						}
					}
				} catch (error) {
					await acpRegistration?.dispose().catch(() => {});
					await acpBackend?.dispose().catch(() => {});
					throw error;
				}
				const reader = new SessionReader(session);
				return {
					cancel: () => agent.notify("session/cancel", { sessionId: session.sessionId }),
					dispose: async () => {
						reader.stop();
						session.dispose();
						await acpRegistration?.dispose().catch(() => {});
						await acpBackend?.dispose().catch(() => {});
						await agent.request(
							"session/close",
							{ sessionId: session.sessionId },
							{ cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true },
						);
					},
					prompt: (text, response, onLate) => reader.prompt(text, response, onLate),
				};
			},
		};
	},
};

interface Turn {
	response: AcpResponse;
	messageId?: string;
	inserted: boolean;
	active: boolean;
	buffer: SessionUpdate[];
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
	private readonly session: ActiveSession;
	private turn?: Turn;
	private late?: (event: SessionUpdate) => void;
	private stopped = false;

	constructor(session: ActiveSession) {
		this.session = session;
		void this.run();
	}

	stop(): void {
		this.stopped = true;
		this.turn?.reject(new Error("ACP session closed"));
		this.turn = undefined;
		this.late = undefined;
	}

	private async run(): Promise<void> {
		try {
			for (;;) {
				const { update: event } = await this.session.nextUpdate();
				if (this.stopped) return;
				const turn = this.turn;
				if (turn) {
					// The reply may arrive after early updates; buffer until the messageId is known.
					if (turn.messageId === undefined) {
						turn.buffer.push(event);
						continue;
					}
					this.applyTurn(turn, event);
				} else {
					this.late?.(event);
				}
			}
		} catch (error) {
			this.turn?.reject(error);
			this.turn = undefined;
		}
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

	async prompt(text: string, response: AcpResponse, onLate?: LateAnswer): Promise<string | null | undefined> {
		this.late = undefined;
		let resolve!: Turn["resolve"];
		let reject!: Turn["reject"];
		const done = new Promise<string | null | undefined>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		const turn: Turn = { response, inserted: false, active: false, buffer: [], resolve, reject };
		this.turn = turn;
		const { messageId } = await this.session.prompt(text);
		turn.messageId = messageId;
		for (const event of turn.buffer) {
			if (this.turn !== turn) break;
			this.applyTurn(turn, event);
		}
		turn.buffer = [];
		const stopReason = await done;
		// Keep reading post-idle output for this session until the next prompt or close.
		if (onLate && !this.stopped) this.late = lateSink(onLate);
		return stopReason;
	}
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
