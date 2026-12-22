// Wire peer for clean, unacknowledged and failed cancellation; session IDs persist across launches.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
const remote = join(dir, "remote");
const steering = process.argv[3] === "steering";
const marker = "pi.sameTurnSteering";
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
let v1;
let sessionId;
let pending;
let text;
let seq = 0;
let model = "alpha";
let tried = false;
const configOptions = () => [{ [v1 ? "id" : "configId"]: "model", name: "Model", category: "model",
	type: "select", currentValue: model, options: ["alpha", "beta"].map((value) => ({ value, name: value })) }];
const update = (event) => send({ method: "session/update", params: { sessionId, update: event } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", messageId: `reply-${seq}`, content: { type: "text", text } });
const done = (stopReason) => {
	if (v1) send({ id: pending, result: { stopReason } });
	else update({ sessionUpdate: "state_update", state: "idle", stopReason });
};
const usage = (fields) => update({ sessionUpdate: "usage_update", ...fields });
const cancelError = { code: -32603, message: "fixture cancellation failed" };
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result } = JSON.parse(line);
	appendFileSync(join(dir, "wire"), `${JSON.stringify({ pid: process.pid, method, params, id, result })}\n`);
	if (method === "initialize") {
		const failed = join(dir, "failed");
		if (process.argv[3] === "preflight" && !existsSync(failed)) {
			writeFileSync(failed, "1");
			send({ id, error: cancelError });
			continue;
		}
		if (params.protocolVersion !== 2) throw new Error("Expected v2 offer");
		v1 = "clientCapabilities" in params;
		const session = steering ? { _meta: { [marker]: "messageId/1" } } : {};
		send({ id, result: v1
			? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }
			: { protocolVersion: 2, info: { name: "controlled-peer", version: "1" }, capabilities: process.argv[3] === "sparse" ? {} : { session } } });
	} else if (method === "session/new") {
		sessionId = randomUUID();
		writeFileSync(remote, sessionId);
		send({ id, result: { sessionId, configOptions: configOptions() } });
	} else if (method === "session/resume") {
		if (!existsSync(remote) || readFileSync(remote, "utf8") !== params.sessionId) throw new Error("Unexpected resume ID");
		sessionId = params.sessionId;
		if (!v1) update({ sessionUpdate: "replay_complete" });
		send({ id, result: { configOptions: configOptions() } });
	} else if (method === "session/set_config_option") {
		model = params.value;
		send({ id, result: { configOptions: configOptions() } });
	} else if (method === "session/prompt") {
		pending = id;
		text = params.prompt[0].text;
		if (text === "reject prompt") {
			send({ id, error: { code: -32602, message: "Rejected before insertion" } });
			continue;
		}
		if (text === "lose transport") process.exit(0);
		if (text === "retry prompt" && !tried) {
			tried = true;
			send({ id, error: cancelError });
			continue;
		}
		const messageId = `input-${++seq}`;
		if (!v1) {
			send({ id, result: { messageId } });
			if (steering && text.startsWith("wait for delayed ")) {
				const echo = { sessionUpdate: "user_message", messageId, content: params.prompt };
				const running = { sessionUpdate: "state_update", state: "running" };
				const delayedEcho = text.endsWith("echo");
				update(delayedEcho ? running : echo);
				const release = setInterval(() => {
					if (!existsSync(join(dir, "release"))) return;
					clearInterval(release);
					update(delayedEcho ? echo : running);
				}, 5);
				release.unref();
				continue;
			}
			update({ sessionUpdate: "user_message", messageId, content: params.prompt });
			update({ sessionUpdate: "state_update", state: "running" });
		}
		if (text === "usage" || text === "usage next" || text === "usage clear") {
			if (text === "usage") {
				usage({ used: 20, size: 1000 });
				usage(v1 ? { used: 125, size: 1000 } : { used: 125 });
			} else if (text === "usage next") usage({ used: 200 });
			else usage({ size: null });
			chunk("waiting");
		} else if (text.startsWith("wait")) {
			chunk("waiting");
			if (text === "wait for input") send({ id: "form", method: "elicitation/create", params: {
				sessionId, mode: "form", message: "Enter a choice", requestedSchema: { type: "object", properties: {} },
			} });
		} else {
			chunk(`answer: ${text}`);
			done("end_turn");
		}
	} else if (method === "session/cancel") {
		if (text === "wait for timeout" || text === "wait for input") continue;
		if (text === "wait for late stop") {
			setTimeout(() => {
				done("cancelled");
				// A round trip after idle proves the client has dispatched the terminal frame.
				const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
				send({ id: "barrier", method: "session/request_permission", params: v1
					? { sessionId, toolCall: { toolCallId: "barrier", title: "Barrier" }, options }
					: { sessionId, title: "Barrier", options } });
			}, 1800);
			continue;
		}
		if (text === "wait for error") {
			if (v1) send({ id: pending, error: cancelError });
			else update({ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: cancelError });
		} else done(text === "wait for end" ? "end_turn" : "cancelled");
	} else if (id === "barrier" && result?.outcome?.outcome === "cancelled") {
		writeFileSync(join(dir, "settled"), "1");
	} else if (id === "form" && result?.action === "cancel") {
		done("cancelled");
	} else if (method === "session/close") {
		send({ id, result: {} });
	}
}
if (process.argv[3] === "cleanup") {
	// Finish a final stdout write during cleanup. Destroying the pipe before EOF causes EPIPE.
	await new Promise((resolve, reject) => {
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "fixture/closing" })}\n`, (error) => {
			if (error) reject(error);
			else resolve();
		});
	});
	writeFileSync(join(dir, `eof-${process.pid}`), "clean shutdown\n");
}
