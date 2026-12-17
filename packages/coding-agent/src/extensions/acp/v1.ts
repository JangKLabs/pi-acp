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

export const acpV1: AcpFamily = {
	provider: "acp-v1",
	name: "ACP v1",
	env: "PI_ACP_V1_AGENTS",
	connect(stream, elicitation) {
		let sessionId: string | undefined;
		const provider = new McpOverAcpProvider();
		let receive: ((notification: SessionNotification) => void) | undefined;
		const connection = withMcpOverAcpHandler(
			client({ name: "pi" })
				.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }))
				.onRequest("elicitation/create", ({ params, signal }) => {
					if (!elicitation) throw RequestError.invalidParams(undefined, "Pi does not advertise elicitation");
					return elicitation.create(params, sessionId, signal);
				})
				.onNotification("session/update", ({ params }) => receive?.(params)),
			provider,
		).connect(stream);
		const { agent } = connection;
		return {
			closed: connection.closed,
			close: (error) => connection.close(error),
			async start(target, options) {
				const { cwd, modelId, resumeId } = target;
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
					sessionId = session.sessionId;
					if (modelId) {
						const selector = session.configOptions?.find(
							(o) => o.type === "select" && (o.category ?? o.id) === "model",
						);
						if (!selector) {
							// Older ACPv1 agents expose models.availableModels instead of configOptions.
							await agent.request("session/set_model", { sessionId, modelId }, options);
						} else if (selector.currentValue !== modelId) {
							const configId = selector.id;
							const { configOptions } = await agent.request(
								"session/set_config_option",
								{ sessionId, configId, value: modelId },
								options,
							);
							if (!configOptions.some((o) => o.id === configId && o.currentValue === modelId)) {
								throw new Error(`ACPv1 agent did not select ${modelId}`);
							}
						}
					}
					const id = sessionId;
					return {
						resumableId: lifecycle?.resume ? id : undefined,
						cancel: () => agent.notify("session/cancel", { sessionId: id }),
						dispose,
						async prompt(text, response) {
							const write = project(response);
							receive = (event) => {
								if (event.sessionId === id) write(event.update);
							};
							try {
								const result = await agent.request("session/prompt", {
									sessionId: id,
									prompt: [{ type: "text", text }],
								});
								return result.stopReason;
							} finally {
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
	let block = 0;
	let previousKind: "text" | "thinking" | undefined;
	let previousId: string | null | undefined;
	return (update: SessionUpdate) => {
		switch (update.sessionUpdate) {
			case "tool_call":
			case "tool_call_update":
				response.remoteTool();
				previousKind = undefined;
				break;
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
