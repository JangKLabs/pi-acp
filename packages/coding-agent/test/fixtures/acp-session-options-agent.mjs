// ACP2 peer with per-session selectors and Agy-shaped metadata, no inference.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [wire, scenario, behavior] = process.argv.slice(2);
const trace = (frame) => appendFileSync(wire, `${JSON.stringify(frame)}\n`);
const send = (frame) => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
const sessionId = "fixture-options";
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
		}}});
	} else if (method === "session/new" || method === "session/resume") {
		trace({setup:method, meta:params._meta, systemPrompt:params.systemPrompt, dirs:params.additionalDirectories});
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
		if (behavior === "cold-effort" || behavior === "agent-choice") trace({effort:values.thought_level});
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
	} else if (method === "session/close") reply(id, {});
}
