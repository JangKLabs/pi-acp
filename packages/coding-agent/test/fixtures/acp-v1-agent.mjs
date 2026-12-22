// A v1 peer: session/prompt stays open while chunks without message IDs arrive.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const sessionId = "v1-session";
const update = (sessionUpdate, fields) =>
	send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const text = (value) => ({ type: "text", text: value });
let turn = 0;
const catalog = process.argv[3] === "catalog";
const model = {
	id: "backend", name: "Model", category: "model", type: "select", currentValue: "neon",
	options: [{ name: "Neon", value: "neon" }, { name: "Hydrogen", value: "hydrogen" }],
};
let pending;
const finish = (stopReason) => send({ id: pending, result: { stopReason } });

for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result } = JSON.parse(line);
	if (method === "initialize") {
		if (params.protocolVersion !== 2 || !params.info || !params.capabilities || !params.clientInfo || !params.clientCapabilities) throw new Error("Expected v2 offer with legacy aliases");
		send({ id, result: { protocolVersion: process.argv[3] === "mismatch" ? 2 : 1, agentCapabilities: {} } });
	} else if (method === "session/new") {
		if (!params.cwd || params.mcpServers.length !== 0) throw new Error("Unexpected session");
		send({ id, result: { sessionId, configOptions: catalog ? [model] : undefined } });
	} else if (method === "session/set_config_option") {
		if (params.sessionId !== sessionId || params.configId !== "backend" || params.type !== undefined) throw new Error("Invalid selection");
		if (params.value === "hydrogen") model.currentValue = params.value;
		send({ id, result: { configOptions: [model] } });
	} else if (method === "session/prompt") {
		if (params.sessionId !== sessionId || params.prompt.length !== 1) throw new Error("Unexpected transcript");
		pending = id;
		const input = (catalog ? model.currentValue + ": " : "") + params.prompt[0].text;
		turn++;
		update("agent_thought_chunk", { content: text("v1 ") });
		update("agent_thought_chunk", { content: text("summary") });
		if (input === "wait") continue;
		if (input === "drop") process.exit(0);
		update("tool_call", { toolCallId: "tool", title: "remote", status: "pending" });
		if (input === "permission") {
			send({ id: "permission", method: "session/request_permission", params: {
				sessionId, toolCall: { toolCallId: "tool", title: "remote" },
				options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
			} });
			continue;
		}
		update("tool_call_update", { toolCallId: "tool", status: "completed" });
		update("agent_message_chunk", { content: text("v1 ") });
		update("agent_message_chunk", { content: text(turn + ": " + input) });
		if (input === "more") {
			update("agent_thought_chunk", { content: text("later") });
			update("agent_message_chunk", { content: text("final") });
		}
		finish(input === "limit" ? "max_tokens" : "end_turn");
	} else if (id === "permission") {
		update("agent_message_chunk", { content: text(result.outcome.outcome) });
		finish("end_turn");
	} else if (method === "session/cancel") {
		appendFileSync(process.argv[2], params.sessionId);
		finish("cancelled");
	}
}
