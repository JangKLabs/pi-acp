/** ACPv2: correlate the inserted message with an active-to-idle transition. */
import {
	type ActiveSession,
	ContentBlock,
	client,
	IdleStateUpdate,
	PROTOCOL_VERSION,
	SessionConfigOption,
	SessionUpdate,
	StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import { VERSION } from "../../config.ts";
import type { AcpFamily } from "./connection.ts";
import type { AcpResponse } from "./response.ts";

export const acpV2: AcpFamily = {
	provider: "acp",
	name: "ACP v2",
	env: "PI_ACP_AGENTS",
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
						info: { name: "pi", version: VERSION },
						capabilities: {},
					},
					options,
				);
				if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("The peer does not support ACPv2");
				const session = await agent.buildSession(cwd).start(options);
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
								(o) => o.configId === configId && SessionConfigOption.isSelect(o) && o.currentValue === modelId,
							)
						) {
							throw new Error(`ACPv2 agent did not select ${modelId}`);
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
	// The reply acknowledges insertion only. The SDK queues updates even when the
	// echo or the final idle transition arrives before the reply.
	const { messageId } = await session.prompt(text);
	let inserted = false;
	let active = false;
	for (;;) {
		const { update: event } = await session.nextUpdate();
		if (SessionUpdate.isUserMessage(event) || SessionUpdate.isUserMessageChunk(event)) {
			if (event.messageId === messageId) inserted = true;
			continue;
		}
		// Running can precede insertion. A repeated idle snapshot may include
		// the previous turn's stop reason, even after this turn's user echo.
		if (SessionUpdate.isStateUpdate(event)) {
			if (StateUpdate.isIdle(event)) {
				if (inserted && active) {
					if (IdleStateUpdate.isError(event)) throw new Error(event.error?.message ?? "ACP agent failed");
					return event.stopReason;
				}
				active = false;
			} else if (StateUpdate.isRunning(event) || StateUpdate.isRequiresAction(event)) {
				active = true;
			}
		}
		if (inserted) update(response, event);
	}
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
