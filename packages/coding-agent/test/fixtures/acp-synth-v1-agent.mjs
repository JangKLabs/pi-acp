// Controlled ACP1 agent for Roger synthesis; the fixture calls MCP over native HTTP.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
const hookMode = process.argv[3] === "--hook-collapse";
const modeOnly = process.argv[3] === "--mode-only";
const steering = process.argv[3] === "--steering";
const controls = modeOnly || process.argv[3] === "--controls";
const trace = (entry) => appendFileSync(join(dir, "native.jsonl"), `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const content = (text) => ({ type: "text", text });
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: content(text) });
const configOptions = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "fixture", name: "Fixture" }] }];
const mcpVersion = "2026-07-28";
const schema = {
	type: "object", required: ["seat", "count"], properties: {
		seat: { type: "string", title: "Seat", enum: ["window", "aisle"] },
		count: { type: "integer", title: "Count", minimum: 1 },
	},
};
let sessionId, server, active, formCap;
const reverse = new Map();
let nextId = 0;

function ask(form, unexpected = false) {
	// A v1 peer needs its own capability spelling even when the first offer is v2.
	if (unexpected) assert.equal(formCap, undefined);
	else assert.ok(formCap?.form);
	const id = `question-${++nextId}`;
	const pending = Promise.withResolvers();
	reverse.set(id, pending);
	trace({ sent: "elicitation/create", id });
	send({ id, method: "elicitation/create", params: { sessionId, ...form } });
	return pending.promise;
}

async function mcp(method, params, capabilities = {}) {
	assert.equal(server?.type, "http");
	const url = new URL(server.url);
	assert.equal(url.hostname, "127.0.0.1");
	const id = `native-mcp-${++nextId}`;
	const res = await fetch(url, {
		method: "POST", signal: AbortSignal.timeout(5000),
		headers: {
			...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
			"content-type": "application/json", accept: "application/json, text/event-stream",
			"mcp-method": method, "mcp-protocol-version": mcpVersion, ...(params.name ? { "mcp-name": params.name } : {}),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
			"io.modelcontextprotocol/protocolVersion": mcpVersion,
			"io.modelcontextprotocol/clientCapabilities": capabilities,
		} } }),
	});
	const text = await res.text();
	assert(res.ok, text);
	const packets = res.headers.get("content-type")?.includes("text/event-stream")
		? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)))
		: [JSON.parse(text)];
	const response = packets.find((packet) => packet.id === id);
	assert(response && !response.error, text);
	trace({ http: method, resultType: response.result.resultType });
	return response.result;
}

function hook(event, payload = {}) {
	const groups = JSON.parse(readFileSync(join(process.env.PI_ACP_HOOK_FIXTURE_HOME, "hooks.json"), "utf8"))["roger-acpx"];
	const [binding] = groups[event];
	const handler = binding.hooks?.[0] ?? binding;
	assert.equal(handler.type, "command");
	assert.match(handler.command, / acpx hook --endpoint /);
	const reply = JSON.parse(execSync(handler.command, {
		input: JSON.stringify({ event, conversationId: sessionId, ...payload }), encoding: "utf8", timeout: 5000,
	}));
	trace({ hook: event, reply });
	return reply;
}

async function collapse(order) {
	const name = "read";
	const args = { path: join(dir, "marker.txt") };
	const id = "collapse-call";
	const report = (sessionUpdate, status) => {
		trace({ report: status });
		update({ sessionUpdate, toolCallId: id, title: "pi__read", kind: "read", status, rawInput: args });
	};
	assert((await mcp("tools/list", {})).tools.some((tool) => tool.name === name));
	if (order === "report-first") report("tool_call", "in_progress");
	if (order !== "no-hook") assert.deepEqual(hook("PreToolUse", { toolCall: { id, name: "pi__read", args } }), {});
	const result = await mcp("tools/call", { name, arguments: args });
	assert.equal(result.resultType, "complete");
	assert.equal(result.isError ?? false, false);
	report("tool_call_update", "completed");
	chunk(result.content[0].text);
}

function finish(stopReason) {
	const id = active;
	active = undefined;
	send({ id, result: { stopReason } });
	trace({ sent: "prompt-end", stopReason });
}

async function prompt(text) {
	if (text === "invalid") {
		// Ambient telemetry is not proof of insertion; the prompt below is rejected.
		update({ sessionUpdate: "usage_update", used: 12, size: 1000 });
		const id = active;
		active = undefined;
		send({ id, error: { code: -32602, message: "fixture rejected before insertion" } });
		return;
	}
	if (text === "hold") { chunk("waiting"); return; }
	if (text === "form" || text === "cancel form" || text === "unexpected form") {
		const reply = await ask({ mode: "form", message: "Choose seats", requestedSchema: schema }, text === "unexpected form");
		trace({ formReply: reply });
		if (text === "cancel form") {
			assert.equal(reply.action, "cancel");
			finish("cancelled");
			return;
		}
		chunk(`${reply.action} ${reply.content?.seat ?? ""} ${reply.content?.count ?? ""}`);
	} else if (hookMode) {
		await collapse(text);
	} else if (text === "bridge") {
		assert.deepEqual((await mcp("tools/list", {})).tools.map((tool) => tool.name), ["read_marker"]);
		const params = { name: "read_marker", arguments: {} };
		const caps = { elicitation: { form: {} } };
		const pause = await mcp("tools/call", params, caps);
		assert.equal(pause.resultType, "input_required");
		const reply = await ask(pause.inputRequests.choice.params);
		trace({ formReply: reply });
		const result = await mcp("tools/call", { ...params, requestState: pause.requestState, inputResponses: { choice: reply } }, caps);
		assert.equal(result.resultType, "complete");
		assert.equal(result.isError ?? false, false);
		chunk(result.content[0].text);
	} else chunk(`echo:${text}`);
	finish("end_turn");
}

for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params, result, error } = JSON.parse(line);
	if (method) trace({ method, sessionId: params?.sessionId, protocol: params?.protocolVersion, key: params?.idempotencyKey, input: params?.prompt?.[0]?.text });
	if (method === "initialize") {
		// Roger offers v2 first; a v1 agent answers with the version it speaks, as Kimi and Agy do.
		assert.ok(params.protocolVersion === 1 || params.protocolVersion === 2);
		formCap = params.clientCapabilities?.elicitation;
		trace({ formCap });
		// Matching the existing qualified signature exercises the same HTTP bridge as agy.
		send({ id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" },
			agentCapabilities: { mcpCapabilities: { http: true, ...(hookMode && { acp: false }) }, sessionCapabilities: { resume: {}, list: {}, close: {} } } } });
	} else if (method === "session/new" || method === "session/resume") {
		server = params.mcpServers[0];
		if (method === "session/new") {
			sessionId = randomUUID();
			writeFileSync(join(dir, "session"), sessionId);
		} else {
			sessionId = readFileSync(join(dir, "session"), "utf8");
			assert.equal(params.sessionId, sessionId);
		}
		if (hookMode) {
			assert.equal(params.systemPrompt, undefined, "unsupported append must not leak into ACP1 setup");
			assert.deepEqual(hook("SessionStart"), { injectSteps: [{ systemMessage: { systemMessage: "Pi hook append marker" } }] });
			assert.deepEqual(hook("SessionStart"), {});
		}
		if (controls) update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact conversation" }] });
		const modes = controls ? { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "deny", name: "Deny" }] } : undefined;
		const online = modeOnly && existsSync(join(dir, "online"));
		if (online) configOptions[0].currentValue = "fixture";
		send({ id, result: { sessionId, configOptions: modeOnly && !online ? [] : configOptions, modes } });
	} else if (controls && method === "session/set_mode") {
		assert.equal(params.modeId, "deny");
		send({ id, result: {} });
	} else if (method === "session/set_config_option") {
		assert.equal(params.type, undefined);
		if (controls && params.configId === "thought_level") {
			assert.equal(params.value, "high");
			configOptions[1].currentValue = params.value;
		} else {
			assert.equal(params.configId, "model");
			assert.equal(params.value, modeOnly ? "default" : "fixture");
			configOptions[0].currentValue = params.value;
			if (controls) configOptions.push({ id: "thought_level", type: "select", name: "Reasoning effort", currentValue: "low",
				options: [{ group: "effort", name: "Effort", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] });
		}
		send({ id, result: { configOptions } });
	} else if (method === "session/prompt") {
		if (steering && active !== undefined) {
			assert.notEqual(id, active);
			assert.equal(params._meta?.["pi.sameTurnSteering"], undefined);
			const text = params.prompt[0].text;
			if (text === "reject") {
				send({ id, error: { code: -32603, message: "steer refused" } });
				finish("end_turn");
				continue;
			}
			chunk(` + ${text}`);
			if (text === "late") finish("end_turn");
			send({ id, result: { stopReason: "end_turn" } });
			if (text !== "late") finish("end_turn");
			continue;
		}
		assert.equal(active, undefined, "Roger dispatched overlapping ACP1 turns");
		active = id;
		void prompt(params.prompt[0].text).catch((error) => {
			const id = active;
			active = undefined;
			trace({ fixtureError: error.message });
			send({ id, error: { code: -32603, message: error.message } });
		});
	} else if (method === "session/cancel" && active !== undefined) {
		if (reverse.size) {
			for (const requestId of reverse.keys()) send({ method: "$/cancel_request", params: { requestId } });
		} else finish("cancelled");
	} else if (method === "session/close") {
		send({ id, result: {} });
	} else if (reverse.has(id)) {
		const waiter = reverse.get(id);
		reverse.delete(id);
		if (error) waiter.reject(new Error(error.message));
		else waiter.resolve(result);
	}
}
