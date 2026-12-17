/** ACPv1: stream notifications until the prompt reply completes the turn. */
import {
	type ActiveSession,
	client,
	McpOverAcpProvider,
	type McpServerRegistration,
	PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk/unstable";
import { VERSION } from "../../config.ts";
import type { AcpFamily } from "./connection.ts";
import { resolveAcpHttpMcp } from "./mcp.ts";
import { type AcpMcpBackend, acpMcpHandler, buildAcpMcpBackend, withMcpOverAcpHandler } from "./mcp-over-acp.ts";
import type { AcpResponse } from "./response.ts";

export const acpV1: AcpFamily = {
	provider: "acp-v1",
	name: "ACP v1",
	env: "PI_ACP_V1_AGENTS",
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
						clientInfo: { name: "pi", version: VERSION },
						clientCapabilities: {},
					},
					options,
				);
				if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error("The peer does not support ACPv1");
				// Delegate only explicitly opted-in named HTTP MCP entries, gated on mcpCapabilities.http.
				const httpMcp = mcp?.length ? resolveAcpHttpMcp(mcp, cwd) : { servers: [], skipped: [] };
				const httpCapable = result.agentCapabilities?.mcpCapabilities?.http === true;
				if (httpMcp.servers.length && !httpCapable) {
					notify?.(
						`ACP v1 agent does not advertise HTTP MCP; tools unavailable: ${httpMcp.servers.map((s) => s.name).join(", ")}`,
					);
				}
				for (const skip of httpMcp.skipped) notify?.(`ACP MCP "${skip.name}" skipped: ${skip.reason}`);
				let builder = agent.buildSession(cwd);
				if (httpCapable) for (const server of httpMcp.servers) builder = builder.withMcpServer(server);
				// type:acp provider: handshake-conditional + named opt-in. Missing either skips registration
				// (not a connection failure). Genuine @mcp/server backend bridging the named providers.
				const acpCapable =
					(result.agentCapabilities?.mcpCapabilities as { acp?: boolean } | undefined)?.acp === true;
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
				} catch (error) {
					await acpRegistration?.dispose().catch(() => {});
					await acpBackend?.dispose().catch(() => {});
					throw error;
				}
				return {
					cancel: () => agent.notify("session/cancel", { sessionId: session.sessionId }),
					dispose: async () => {
						session.dispose();
						await acpRegistration?.dispose().catch(() => {});
						await acpBackend?.dispose().catch(() => {});
					},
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
