// Stdio ACP peer: the state file survives the child, not the MCP registration.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [dir, mode] = process.argv.slice(2);
const state = join(dir, "remote");
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
let sessionId, serverId, v1, pending;
const update = (event) => send({ method: "session/update", params: { sessionId, update: event } });
const model = {
	name: "Model",
	category: "model",
	type: "select",
	currentValue: "default",
	options: [
		{ name: "Default", value: "default" },
		{ name: "Selected", value: "selected" },
	],
};
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result } = JSON.parse(line);
	if (method) appendFileSync(join(dir, "wire"), `${JSON.stringify({ method, params })}\n`);
	if (method === "initialize") {
		if (params.protocolVersion !== 2) throw new Error("Expected v2 offer");
		v1 = "clientCapabilities" in params;
		model[v1 ? "id" : "configId"] = "engine";
		const lifecycle = mode === "legacy" ? {} : { resume: {}, close: {} };
		send({
			id,
			result: v1
				? {
						protocolVersion: 1,
						agentCapabilities: { sessionCapabilities: lifecycle, mcpCapabilities: { acp: true } },
					}
				: {
						protocolVersion: 2,
						info: { name: "test", version: "1" },
						capabilities: { session: { mcp: { acp: {} } } },
					},
		});
	} else if (method === "session/new" || method === "session/resume") {
		serverId = params.mcpServers?.[0]?.serverId;
		if (method === "session/new") {
			sessionId = randomUUID();
			send({ id, result: { sessionId, configOptions: [model] } });
		} else {
			sessionId = params.sessionId;
			if (mode === "missing-tool") {
				send({ id, error: { code: -32002, message: "Missing tool", data: { tool: "read_marker" } } });
				continue;
			}
			if (!existsSync(state) || readFileSync(state, "utf8") !== sessionId) {
				send({ id, error: { code: -32002, message: "Missing session", data: { sessionId } } });
				continue;
			}
			if (!v1) {
				if (mode === "replay_message" || mode === "replay_chunk") {
					update({
						sessionUpdate: mode === "replay_message" ? "user_message" : "user_message_chunk",
						messageId: "input",
						content:
							mode === "replay_message"
								? [{ type: "text", text: "one" }]
								: { type: "text", text: "one" },
					});
				}
				update({
					sessionUpdate: "agent_message",
					messageId: "old",
					content: [{ type: "text", text: "old reply" }],
				});
				update({ sessionUpdate: "replay_complete" });
			}
			send({ id, result: { configOptions: [model] } });
		}
	} else if (method === "session/set_config_option") {
		if (params.sessionId !== sessionId || params.configId !== "engine") throw new Error("wrong model selector");
		model.currentValue = params.value;
		send({ id, result: { configOptions: [model] } });
	} else if (method === "session/prompt") {
		if (params.sessionId !== sessionId || model.currentValue !== "selected")
			throw new Error("wrong session or model");
		writeFileSync(state, sessionId);
		if (params.prompt[0].text.split("\n").at(-1) === "fail") {
			send({ id, error: { code: -32002, message: "Prompt failed", data: { sessionId } } });
			continue;
		}
		pending = id;
		if (!v1) {
			send({ id, result: { messageId: "input" } });
			update({ sessionUpdate: "user_message", messageId: "input", content: params.prompt });
			update({ sessionUpdate: "state_update", state: "running" });
		}
		send({
			id: "read",
			method: "mcp/message",
			params: {
				sessionId,
				serverId,
				requestId: "read",
				method: "tools/call",
				params: {
					name: "read_marker",
					arguments: {},
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			},
		});
	} else if (id === "read") {
		const content = result?.result?.content?.[0] ?? { type: "text", text: "read failed" };
		update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content });
		if (v1) send({ id: pending, result: { stopReason: "end_turn" } });
		else update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
		if (mode === "drop-idle") {
			process.stdout.end(() => process.exit(0));
			break;
		}
	} else if (method === "session/close") {
		send({ id, result: {} });
	}
}
