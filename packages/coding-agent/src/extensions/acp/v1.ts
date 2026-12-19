/** ACPv1: stream notifications until the prompt reply completes the turn. */
import {
	client,
	type InitializeRequest,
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
	connect(stream, elicitation) {
		let sessionId: string | undefined;
		let promptForms: AbortController | undefined;
		const provider = new McpOverAcpProvider();
		let receive: ((notification: SessionNotification) => void) | undefined;
		const connection = withMcpOverAcpHandler(
			client({ name: "pi" })
				.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }))
				.onRequest("elicitation/create", ({ params, signal }) => {
					if (!elicitation) throw RequestError.invalidParams(undefined, "Pi does not advertise elicitation");
					return elicitation.create(params, sessionId, signal, promptForms?.signal);
				})
				.onNotification("session/update", ({ params }) => receive?.(params)),
			provider,
		).connect(stream);
		const { agent } = connection;
		return {
			signal: connection.signal,
			closed: connection.closed,
			close: (error) => connection.close(error),
			async start(target, options) {
				const { cwd, resumeId } = target;
				const initialize: InitializeRequest = {
					protocolVersion: PROTOCOL_VERSION,
					clientInfo: { name: "pi", version: VERSION },
					clientCapabilities: elicitation?.capabilities ?? {},
				};
				const result = await agent.request<"initialize">("initialize", initialize, options);
				if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("The peer does not support ACPv1");
				const caps = result.agentCapabilities;
				const lifecycle = caps?.sessionCapabilities;
				const tools = sessionTools(target, provider, agent, {
					name: "ACP v1",
					http: caps?.mcpCapabilities?.http === true,
					acp: caps?.mcpCapabilities?.acp === true,
				});
				const dispose = async () => {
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
				try {
					const session = await openSession<ResumeSessionResponse>(
						lifecycle?.resume ? resumeId : undefined,
						tools.register,
						(sessionId, mcpServers) => agent.request("session/resume", { sessionId, cwd, mcpServers }, options),
						(mcpServers) => agent.request("session/new", { cwd, mcpServers }, options),
					);
					const id = session.sessionId;
					sessionId = id;
					let configOptions = session.configOptions;
					return {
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
				if (update.content.type !== "text") break;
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
