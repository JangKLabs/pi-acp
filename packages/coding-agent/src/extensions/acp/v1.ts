/** ACPv1: stream notifications until the prompt reply completes the turn. */
import { PROTOCOL_VERSION as OFFER_VERSION } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
	client,
	type InitializeRequest,
	type InitializeResponse,
	McpOverAcpProvider,
	PROTOCOL_VERSION,
	RequestError,
	type ResumeSessionResponse,
	type SessionNotification,
	type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { VERSION } from "../../config.ts";
import type { AcpFamily } from "./connection.ts";
import { sessionTools } from "./mcp.ts";
import { withMcpOverAcpHandler } from "./mcp-over-acp.ts";
import type { AcpResponse } from "./response.ts";
import { openSession } from "./resume.ts";
import { AcpUsage } from "./usage.ts";

export const acpV1: AcpFamily = {
	provider: "acp-v1",
	name: "ACP v1",
	env: "PI_ACP_V1_AGENTS",
	explicitOnly: true,
	connect(stream, elicitation) {
		let initialized: InitializeResponse | undefined;
		let primary: string | undefined;
		let summarizing = false;
		let promptForms: AbortController | undefined;
		const provider = new McpOverAcpProvider();
		let receive: ((notification: SessionNotification) => void) | undefined;
		const connection = withMcpOverAcpHandler(
			client({ name: "pi" })
				.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }))
				.onRequest("elicitation/create", ({ params, signal }) => {
					if (!elicitation || summarizing)
						throw RequestError.invalidParams(undefined, "Pi does not advertise elicitation");
					return elicitation.create(params, primary, signal, promptForms?.signal);
				})
				.onNotification("session/update", ({ params }) => receive?.(params)),
			provider,
			() => summarizing,
		).connect(stream);
		const { agent } = connection;
		return {
			signal: connection.signal,
			closed: connection.closed,
			close: (error) => connection.close(error),
			async start(target, options) {
				const { cwd, resumeId } = target;
				// This route accepts a v1 selection, not a v1 offer.
				const info = { name: "pi", version: VERSION };
				const capabilities = elicitation?.capabilities ?? {};
				const offer = { protocolVersion: OFFER_VERSION, info, capabilities };
				const initialize: InitializeRequest = {
					...offer,
					clientInfo: info,
					clientCapabilities: capabilities,
				};
				let sessionId: string | undefined;
				initialized ??= await agent.request<"initialize">("initialize", initialize, options);
				const result = initialized;
				if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("The peer does not support ACPv1");
				const caps = result.agentCapabilities;
				const lifecycle = caps?.sessionCapabilities;
				if (target.ephemeral && !lifecycle?.close)
					throw new Error("Cannot close a temporary ACPv1 session on this endpoint");
				const tools = sessionTools(target, provider, agent, {
					name: "ACP v1",
					http: caps?.mcpCapabilities?.http === true,
					acp: caps?.mcpCapabilities?.acp === true,
				});
				const closeSession = async () => {
					receive = undefined;

					await tools.dispose();
					if (sessionId && lifecycle?.close) {
						await agent.request(
							"session/close",
							{ sessionId },
							{ cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true },
						);
					}
				};
				const dispose = () =>
					closeSession().finally(() => {
						if (target.ephemeral) summarizing = false;
					});
				if (target.ephemeral) summarizing = true;
				try {
					const session = await openSession<ResumeSessionResponse>(
						lifecycle?.resume ? resumeId : undefined,
						tools.register,
						(sessionId, mcpServers) => agent.request("session/resume", { sessionId, cwd, mcpServers }, options),
						(mcpServers) => agent.request("session/new", { cwd, mcpServers }, options),
					);
					const id = session.sessionId;
					if (target.ephemeral && primary === id)
						throw new Error("ACP returned the conversation ID for a summary");
					sessionId = id;
					if (!target.ephemeral) primary = id;
					let configOptions = session.configOptions;
					return {
						resumed: session.resumed,
						resumableId: lifecycle?.resume ? id : undefined,
						async selectModel(modelId, options) {
							const selector = configOptions?.find(
								(o) => o.type === "select" && (o.category ?? o.id) === "model",
							);
							if (!selector) {
								// Older ACPv1 agents expose models.availableModels instead of configOptions.
								await agent.request("session/set_model", { sessionId: id, modelId }, options);
							} else if (selector.currentValue !== modelId) {
								const { configOptions: updated } = await agent.request(
									"session/set_config_option",
									{ sessionId: id, configId: selector.id, value: modelId },
									options,
								);
								configOptions = updated;
								if (!updated.some((o) => o.id === selector.id && o.currentValue === modelId)) {
									throw new Error(`ACPv1 agent did not select ${modelId}`);
								}
							}
						},
						cancel: () => {
							const sent = agent.notify("session/cancel", { sessionId: id });
							// ACP1 has no requirement for the peer to cancel each pending form itself.
							promptForms?.abort();
							return sent;
						},
						dispose,
						async prompt(prompt, response) {
							const [block] = prompt;
							if (prompt.length !== 1 || block?.type !== "text") throw new Error("ACPv1 requires a text prompt");
							promptForms = elicitation ? new AbortController() : undefined;
							const write = project(response);
							receive = (event) => {
								if (event.sessionId === id) write(event.update);
							};
							try {
								const result = await agent.request("session/prompt", {
									sessionId: id,
									prompt: [{ type: "text", text: block.text }],
								});
								return result.stopReason;
							} finally {
								promptForms = undefined;
								receive = undefined;
							}
						},
					};
				} catch (error) {
					await dispose().catch(() => {});
					throw error;
				}
			},
		};
	},
};

function project(response: AcpResponse) {
	const usage = new AcpUsage();
	let block = 0;
	let previousKind: "text" | "thinking" | undefined;
	let previousId: string | null | undefined;
	return (update: SessionUpdate) => {
		switch (update.sessionUpdate) {
			case "usage_update":
				response.showUsage(usage.update(update));
				break;
			case "tool_call":
			case "tool_call_update": {
				response.observations.report(update);
				previousKind = undefined;
				break;
			}
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				if (update.content.type !== "text") {
					if (update.sessionUpdate === "agent_message_chunk") response.endThinking();
					break;
				}
				const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
				// V1 IDs are optional. Coalesce contiguous chunks, not all text or
				// all thinking in the turn, to preserve interleaved answers and thoughts.
				if (kind !== previousKind || update.messageId !== previousId) block++;
				previousKind = kind;
				previousId = update.messageId;
				response.write(String(block), kind, update.content.text, "append");
				break;
			}
		}
	};
}
