/** ACPv1: stream notifications until the prompt reply completes the turn. */
import { type ActiveSession, client, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { VERSION } from "../../config.ts";
import type { AcpFamily } from "./connection.ts";
import type { AcpResponse } from "./response.ts";

export const acpV1: AcpFamily = {
	provider: "acp-v1",
	name: "ACP v1",
	env: "PI_ACP_V1_AGENTS",
	connect(stream) {
		const connection = client({ name: "pi" })
			.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }))
			.connect(stream);
		const { agent } = connection;
		return {
			close: (error) => connection.close(error),
			async start({ cwd, modelId }, options) {
				const result = await agent.request(
					"initialize",
					{
						protocolVersion: PROTOCOL_VERSION,
						clientInfo: { name: "pi", version: VERSION },
						clientCapabilities: {},
					},
					options,
				);
				if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("The peer does not support ACPv1");
				const session = await agent.buildSession(cwd).start(options);
				if (modelId) {
					const { sessionId, newSessionResponse } = session;
					const selector = newSessionResponse.configOptions?.find(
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
				return {
					cancel: () => agent.notify("session/cancel", { sessionId: session.sessionId }),
					dispose: () => session.dispose(),
					prompt: (text, response) => prompt(session, text, response),
				};
			},
		};
	},
};

async function prompt(session: ActiveSession, text: string, response: AcpResponse) {
	// The SDK queues both the prompt reply and rejection in nextUpdate().
	// Awaiting the reply here would buffer the entire turn, including thoughts.
	void session.prompt(text);
	let block = 0;
	let previousKind: "text" | "thinking" | undefined;
	let previousId: string | null | undefined;
	for (;;) {
		const message = await session.nextUpdate();
		if (message.kind === "stop") return message.stopReason;
		const { update } = message;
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
	}
}
