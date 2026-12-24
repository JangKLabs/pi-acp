// ACP2 peer with per-session selectors and Agy-shaped metadata, no inference.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [wire, scenario, behavior] = process.argv.slice(2);
const trace = (frame) => appendFileSync(wire, `${JSON.stringify(frame)}\n`);
const send = (frame) => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
let sessionId = "fixture-options";
const values = {model:"other", mode:"default", thought_level:"low"};
const allowed = {model:["other","fixture"], mode:["default","review"], thought_level:["low","medium","high"]};
if (behavior === "live-effort") {
	values.thought_level = "xhigh";
	allowed.thought_level = ["xhigh"];
}
// Ring-1 fast-mode shapes: Pi's generic select, Codex's off/fast, Grok's false/true, Claude's boolean.
if (scenario === "speed" || scenario === "speed-clobber") { values.speed = "slow"; allowed.speed = ["slow", "fast"]; }
if (scenario === "speed-codex") { values["fast-mode"] = "off"; allowed["fast-mode"] = ["off", "fast"]; }
if (scenario === "speed-grok") { values["fast-mode"] = "false"; allowed["fast-mode"] = ["false", "true"]; }
const booleans = scenario === "speed-claude" ? { fast: false } : {};
const controls = scenario === "controls" || scenario === "mode-only";
if (scenario === "mode-only") {
	delete values.model;
	delete values.thought_level;
}
if (behavior === "cold-effort") delete values.thought_level;
if (behavior === "unset-effort") {
	values.thought_level = "default";
	allowed.thought_level = ["default", "low", "medium", "high"];
}
const commands = ["one", "two", "three", "compact", "review"].map((name) => ({
	type: "command", name, description: `Peer ${name}`,
	...(name === "review" && { input: { type: "text", hint: "topic" } }),
}));
const configOptions = () => [
	...Object.entries(values).filter(([key]) => scenario !== "nomodel" || key !== "model").map(([key, currentValue]) => ({
		// Codex names the selector fast-mode under the speed category.
		configId:controls && key === "mode" ? "approval" : key, category:key === "fast-mode" ? "speed" : key, name:key, type:"select", currentValue,
		options: controls && key === "mode" ? [{groupId:"policy", name:"Policy", options:allowed[key].map((value) => ({value, name:value}))}] : allowed[key].map((value) => ({value, name:value})),
	})),
	...Object.entries(booleans).map(([key, currentValue]) => ({ configId:key, category:"speed", name:key, type:"boolean", currentValue })),
];
const reply = (id, result) => send({id, result});
const update = (sessionUpdate, fields) => send({method:"session/update", params:{sessionId, update:{sessionUpdate, ...fields}}});
let count = 0;
let reused = false;
for await (const line of createInterface({input:process.stdin})) {
	const {id, method, params} = JSON.parse(line);
	if (method === "initialize") {
		reply(id, {protocolVersion:2, info:{name:"fixture",version:"1"}, capabilities:{session:{
			resume:{}, mcp:{acp:{}}, ...(scenario === "images" && {prompt:{image:{}}}),
			...(scenario === "systemprompt" && {systemPrompt:{}}),
			...((scenario === "systemprompt" || scenario === "dirs") && {additionalDirectories:{}}),
			...(behavior === "sessions-c2" && {fork:{}, title:{}}),
		}}});
	} else if (method === "session/list") {
		trace({list: params.cwd});
		reply(id, {sessions: [{sessionId: "archive-c2", title: "Archived C2", cwd: params.cwd, updatedAt: "2026-12-21T00:00:00Z"}]});
	} else if (method === "session/fork") {
		trace({fork: params.sessionId, cwd: params.cwd});
		reply(id, {sessionId: "forked-c2", configOptions: configOptions()});
	} else if (method === "session/set_title") {
		trace({title: params.title, sessionId: params.sessionId});
		reply(id, {title: `NORMALIZED: ${params.title}`});
	} else if (method === "session/new" || method === "session/resume") {
		trace({
			setup: method,
			meta: params._meta,
			systemPrompt: params.systemPrompt,
			dirs: params.additionalDirectories,
			...(behavior === "sessions-c2" && { sessionId: params.sessionId, replayFrom: params.replayFrom }),
		});
		if (method === "session/resume" && params.sessionId === "archive-c2" && params.replayFrom?.type === "start") {
			send({method:"session/update", params:{sessionId:"archive-c2", update:{sessionUpdate:"user_message", messageId:"u1", content:[{type:"text", text:"preview user"}]}}});
			send({method:"session/update", params:{sessionId:"archive-c2", update:{sessionUpdate:"agent_thought_chunk", messageId:"t1", content:{type:"text", text:"preview "}}}});
			send({method:"session/update", params:{sessionId:"archive-c2", update:{sessionUpdate:"agent_thought_chunk", messageId:"t1", content:{type:"text", text:"thought"}}}});
			send({method:"session/update", params:{sessionId:"archive-c2", update:{sessionUpdate:"agent_message_chunk", messageId:"a1", content:{type:"text", text:"preview answer"}}}});
			send({method:"session/update", params:{sessionId:"archive-c2", update:{sessionUpdate:"state_update", state:"idle", stopReason:"end_turn"}}});
			reply(id, {configOptions: configOptions()});
			continue;
		}
		if (method === "session/resume" && behavior === "reject-resume") {
			send({ id, error: { code: -32002, message: "Not found", data: { sessionId: "different" } } });
			continue;
		}
		if (method === "session/resume" && behavior === "reuse-id") {
			reused = true;
			update("available_commands_update", { availableCommands: commands });
			update("config_option_update", { configOptions: configOptions() });
			send({ id, error: { code: -32002, message: "Not found", data: { sessionId } } });
			continue;
		}
		if (reused) {
			reply(id, { sessionId });
			continue;
		}
		if (behavior === "sessions-c2" && method === "session/resume" && params.sessionId) {
			sessionId = params.sessionId;
		}
		const late = behavior === "late-commands" || behavior === "no-commands";
		reply(id, { ...(method === "session/new" && { sessionId }), configOptions: configOptions(), ...(controls && !late && {availableCommands:commands}) });
		if (behavior === "late-commands") setTimeout(() => update("available_commands_update", { availableCommands: commands }), 120);
	} else if (method === "session/set_config_option") {
		const {configId, type, value} = params;
		trace({set:configId, type, value});
		if (controls && configId === "approval") values.mode = value;
		else if (type === "boolean") booleans[configId] = value;
		else if (scenario !== "mismatch" || configId !== "thought_level") values[configId] = value;
		if (behavior === "cold-effort" && configId === "model") {
			values.thought_level = "high";
			allowed.thought_level = ["high", "xhigh"];
		}
		if (configId === "mode") values.thought_level = "low";
		if (configId === "speed" && scenario === "speed-clobber") values.mode = "default";
		reply(id, {configOptions:configOptions()});
		if (["exit-after-set", "reject-resume", "reuse-id"].includes(behavior)) {
			process.stdin.destroy();
			break;
		}
	} else if (method === "session/prompt") {
		const messageId = `input-${++count}`;
		const input = params.prompt[0].text;
		trace(params.prompt.some((block) => block.type === "image") ? {blocks:params.prompt} : {prompt:input});
		reply(id, {messageId});
		update("user_message", {messageId,content:params.prompt});
		update("state_update", {state:"running"});
		if (controls && input === "/compact") {
			update("available_commands_update", {availableCommands:[]});
			update("config_option_update", {configOptions:configOptions().filter((o) => o.configId !== "thought_level")});
		}
		if (["cold-effort", "agent-choice", "unset-effort"].includes(behavior)) trace({effort:values.thought_level});
		if (behavior === "agent-choice" && input === "switch") {
			values.model = "fixture";
			values.thought_level = "low";
			update("config_option_update", {configOptions:configOptions()});
		}
		if (behavior === "live-effort") {
			trace({effort:values.thought_level});
			if (input === "native") {
				allowed.thought_level = ["xhigh", "native-max"];
				values.thought_level = "native-max";
				update("config_option_update", {configOptions:configOptions()});
			}
			if (input === "replace" || input === "expand") {
				allowed.thought_level = input === "replace" ? ["high"] : ["xhigh", "high", "native-max"];
				if (input === "replace") values.thought_level = "high";
				update("config_option_update", {configOptions:configOptions()});
			}
		}
		if (input === "drift") {
			values.thought_level = "low";
			update("config_option_update", {configOptions:configOptions()});
		}
		update("agent_message_chunk", {messageId:`reply-${count}`, content:{type:"text",text:"fixture answer"}});
		update("state_update", {state:"idle", stopReason:"end_turn"});
		if (behavior === "cold-effort" && input === "disconnect") {
			process.stdin.destroy();
			break;
		}
	} else if (method === "session/close") {
		if (behavior === "sessions-c2") trace({close: params.sessionId});
		reply(id, {});
	}
}
