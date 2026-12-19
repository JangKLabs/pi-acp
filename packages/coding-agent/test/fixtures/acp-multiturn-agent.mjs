// Controlled ACP2 peer: each process accepts one session, but another may resume it.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [wire] = process.argv.slice(2);
const trace = (entry) => appendFileSync(wire, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const pending = new Map();
let sequence = 0;
let sessionId;
let serverId;
let current;
const setup = (params) => {
	serverId = params.mcpServers.find((server) => server.type === "acp" && server.name === "pi")?.serverId;
};
const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const idle = (stopReason) => update("state_update", { state: "idle", stopReason });
const textReply = (text) => {
	update("agent_message_chunk", { messageId: `answer-${current.id}`, content: { type: "text", text } });
	idle("end_turn");
};

function call(turn, suffix, toolCallId) {
	const id = `loan-${++sequence}`;
	const requestId = `${id}-inner`;
	const value = `${turn}/${suffix}`;
	const { promise, resolve } = Promise.withResolvers();
	pending.set(id, resolve);
	update("tool_call_update", {
		toolCallId,
		name: "mark",
		status: "in_progress",
		rawInput: { value },
		_meta: { "roger/mcp": { scope: "tool", serverId, serverName: "pi", toolName: "mark", requestId } },
	});
	send({ id, method: "mcp/message", params: {
		serverId, sessionId, requestId, toolCallId, method: "tools/call",
		params: { name: "mark", arguments: { value }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
	} });
	return { id, result: promise.then((reply) => {
		const error = reply.error?.code ?? reply.result?.error?.code;
		trace({ kind: "loan", value, error, message: reply.error?.message ?? reply.result?.error?.message, result: reply.result?.result?.content?.[0]?.text });
		update("tool_call_update", { toolCallId, status: error === undefined ? "completed" : "cancelled", ...(suffix === "old" && { rawOutput: { old: true } }) });
	}) };
}

async function prompt(id, params) {
	const text = params.prompt.map((block) => block.text).join("\n");
	const turn = text.split("\n").at(-1);
	current = { id, turn };
	trace({ kind: "prompt", sessionId, text, turn });
	const messageId = `user-${id}`;
	send({ id, result: { messageId } });
	update("user_message", { messageId, content: params.prompt });
	update("state_update", { state: "running" });
	if (!serverId) return textReply("ENDURANCE-SUMMARY");
	if (turn === "parallel" || turn === "cancel-waiter" || turn === "abort-queued") {
		const calls = [call(turn, "a", "call-1"), call(turn, "b", "call-2"), call(turn, "c", "call-3")];
		if (turn === "cancel-waiter") send({ method: "$/cancel_request", params: { requestId: calls[1].id } });
		await Promise.all(calls.map((item) => item.result));
		if (turn === "abort-queued") return;
	} else if (turn === "fast-abort" || turn === "wedged-abort") {
		await call(turn, "hold", "hold").result;
		return;
	} else if (turn === "reuse-old" || turn === "reuse-new") {
		await call(turn, turn === "reuse-old" ? "old" : "new", "call-1").result;
	}
	textReply(`ok:${turn}`);
}

for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, ...reply } = JSON.parse(line);
	if (!method) {
		const resolve = pending.get(id);
		pending.delete(id);
		resolve?.(reply);
		continue;
	}
	const result = (body) => send({ id, result: body });
	switch (method) {
		case "initialize":
			result({ protocolVersion: 2, info: { name: "endurance", version: "1" }, capabilities: { session: { mcp: { acp: {} } } } });
			break;
		case "session/new":
			trace({ kind: "new", busy: !!sessionId, loan: params.mcpServers.length > 0 });
			if (sessionId) send({ id, error: { code: -32602, message: "Only one session per process" } });
			else {
				sessionId = `endurance-${process.pid}`;
				setup(params);
				result({ sessionId });
			}
			break;
		case "session/resume":
			sessionId = params.sessionId;
			setup(params);
			trace({ kind: "resume", sessionId });
			result({});
			break;
		case "session/prompt":
			void prompt(id, params);
			break;
		case "session/cancel":
			trace({ kind: "cancel", turn: current.turn });
			if (current.turn !== "wedged-abort") idle("cancelled");
			break;
		case "session/close":
			trace({ kind: "close", sessionId });
			if (current?.turn !== "wedged-abort") result({});
			break;
	}
}
