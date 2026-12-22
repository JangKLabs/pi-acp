// Controlled stdio peer: reports the actual client capabilities and reverse-request replies.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const sessionId = "elicitation-session";
const schema = {
	type: "object",
	properties: {
		seat: { type: "string", title: "Seat", oneOf: [{ title: "Window", const: "window" }, { title: "Aisle", const: "aisle" }] },
		count: { type: "integer", title: "Passengers", minimum: 1, maximum: 4 },
		quiet: { type: "boolean", title: "Quiet carriage" },
		extras: { type: "array", title: "Extras", minItems: 1, items: { type: "string", enum: ["wifi", "tea"] } },
		note: { type: "string", title: "Note" },
	},
	required: ["seat", "count", "quiet", "extras"],
};
const form = (id, overrides = {}) => send({ id, method: "elicitation/create", params: {
	sessionId, mode: "form", message: "Choose your reservation", requestedSchema: schema, ...overrides,
} });
const update = (event) => send({ method: "session/update", params: { sessionId, update: event } });
const finish = () => {
	const content = { type: "text", text: JSON.stringify({ advertised, responses }) };
	update({ sessionUpdate: "agent_message_chunk", messageId: "result", content });
	if (v1) send({ id: prompt, result: { stopReason: "end_turn" } });
	else update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
};
let v1, advertised, prompt, expected, setup;
let responses = {};
if (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result, error } = JSON.parse(line);
	if (method === "initialize") {
		if (params.protocolVersion !== 2) throw new Error("Expected v2 offer");
		v1 = "clientCapabilities" in params;
		advertised = (v1 ? params.clientCapabilities : params.capabilities)?.elicitation ?? null;
		send({ id, result: v1 ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
			: { protocolVersion: 2, info: { name: "controlled-peer", version: "1" }, capabilities: { session: {} } } });
	} else if (method === "session/new") {
		if (process.argv[3] === "request-scope") {
			setup = id;
			form("setup", { sessionId: undefined, requestId: id, message: "Configure the reservation", requestedSchema: { type: "object", properties: {} } });
		} else send({ id, result: { sessionId } });
	} else if (method === "session/prompt") {
		prompt = id;
		if (!v1) {
			send({ id, result: { messageId: "input" } });
			update({ sessionUpdate: "user_message", messageId: "input", content: params.prompt });
			update({ sessionUpdate: "state_update", state: "requires_action" });
		}
		const mode = params.prompt[0].text;
		if (mode === "report") {
			finish();
		} else if (mode === "cancel one") {
			expected = 2;
			form("first", { message: "First request" });
			form("second", { message: "Second request" });
			send({ method: "$/cancel_request", params: { requestId: "first" } });
		} else if (mode === "invalid") {
			expected = 5;
			form("url", { mode: "url", url: "file:///not-a-web-url", elicitationId: "url-id" });
			form("invalid", { requestedSchema: { type: "object", properties: { field: { type: "future" } }, required: ["field"] } });
			form("other", { sessionId: "someone-else" });
			form("expired", { sessionId: undefined, requestId: id + 9000 });
			send({ id: "permission", method: "session/request_permission", params: v1 ? {
				sessionId, toolCall: { toolCallId: "tool", title: "Run tool" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
			} : { sessionId, title: "Run tool", options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } });
		} else {
			expected = 1;
			form("form");
		}
	} else if (method === "session/close") {
		send({ id, result: {} });
	} else if (id === "setup") {
		responses.setup = result ?? error.code;
		send({ id: setup, result: { sessionId } });
	} else if (typeof id === "string" && (result || error)) {
		responses[id] = result ?? (error.code === -32603 ? error : error.code);
		if (Object.keys(responses).length === expected) {
			finish();
			responses = {};
		}
	}
}
