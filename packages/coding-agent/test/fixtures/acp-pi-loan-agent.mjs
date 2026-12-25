// A local ACP2 peer that discovers and exercises a Pi tool loan.
import { appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const trace = (entry) => appendFileSync(process.argv[2], `${JSON.stringify(entry)}\n`);
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const sessionId = "loan-fixture";
const steering = process.env.PI_ACP_LOAN_STEERING;
const model = { configId: "model", category: "model", name: "Model", type: "select", currentValue: "fixture", options: [{ value: "fixture", name: "Fixture" }] };
const thought = { configId: "thought_level", category: "thought_level", name: "Thought level", type: "select", currentValue: "low", options: ["low", "medium", "high"].map((value) => ({value, name:value})) };
let server;
let turn = 0;
let next = 0;
let cancelled = false;
let refusedNative = false;
const pending = new Map();
const watched = new Set();
const nativeWatched = new Set();
let withdrawal;
let busy = false;
const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const request = (method, params) => {
	const id = `peer-${++next}`;
	const {promise, resolve} = Promise.withResolvers();
	pending.set(id, resolve);
	send({ id, method, params });
	return promise;
};
const mcp = (method, params, link = {}) => request("mcp/message", {
 ...link,
	serverId: server.serverId,
	requestId: `mcp-${next+1}`,
	method,
	// Deliberately no sessionId/toolCallId: the local bridge may omit both.
	params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
});
const claim = (toolName="write",fields={}) => ({"roger/mcp":{serverId:server.serverId,serverName:"pi",scope:"tool",toolName,...fields}});
const permission = (name, input, whichSession = sessionId) => request("session/request_permission", {
	sessionId: whichSession, title: "Fixture tool", options: [{optionId: "allow", name: "Allow", kind: "allow_once"}],
	subject: {type: "tool_call", toolCall: {toolCallId: `tool-${next+1}`, name, rawInput: input,...(name==="mcp_pi_write" && {_meta:claim()})}},
});
const nativeOptions = [
	{optionId: "guest-grant-all", name: "Grant all", kind: "allow_always"},
	{optionId: "guest-once", name: "Guest allow label", kind: "allow_once"},
	{optionId: "guest-deny", name: "Guest reject label", kind: "reject_once"},
];
const nativeArgs = { Path: "native.txt", Content: "line one\nline two" };
const nativeRequest = (name, { whichSession = sessionId, rawInput = nativeArgs, options = nativeOptions } = {}) =>
	request("session/request_permission", {
		sessionId: whichSession, title: "Untrusted guest title", options,
		subject: {type: "tool_call", toolCall: {toolCallId: `tool-${next+1}`, name, rawInput, status: "pending"}},
	});

async function nativePrompt(text) {
	if (text === "native-correlate") {
		const ask = async (label, toolCall, requestMeta) => {
			const reply = await request("session/request_permission", {
				sessionId, title: label, options: nativeOptions,
				...(requestMeta && { _meta: requestMeta }),
				subject: {type:"tool_call", toolCall},
			});
			trace({ nativeCorrelate: label, outcome: reply.result?.outcome?.outcome });
		};
		update("tool_call_update", { toolCallId: "n1", name: "write_file" });
		update("tool_call_update", { toolCallId: "n1", rawInput: { Path: "a.txt" } });
		await ask("hydrated", { toolCallId: "n1",name:"write_file",rawInput:{Path:"a.txt"} });
		await ask("no-args", { toolCallId: "n2", name: "write_file" });
		await ask("mcp-name", { toolCallId: "n3", name: "mcp__pi__write" });
		await ask("destructive",{toolCallId:"n4",name:"erase_all",rawInput:{scope:"project"}});
await ask("unrecognized",{toolCallId:"n5"});
await ask("server",{toolCallId:"n6",name:"write_file",_meta:{"roger/mcp":{serverId:"other",serverName:"other",scope:"server"}}});
await ask("call-wrapper", { toolCallId: "n7", name: "call_mcp_tool" });
		await ask("not-reviewed", { toolCallId: "n8", name: "run_command" });
		textReply("native correlated", `answer-${turn}`);
		return;
	}
	if (text === "native-review") {
		const other=await nativeRequest("write_file",{whichSession:"wrong-session"});
trace({wrongReview:other.result?.outcome});
		const allow = await nativeRequest("write_file");
		const reject = await nativeRequest("write_file", {
			rawInput: {Path: "other.txt", Content: `${"abc ".repeat(400)}\u001b[2J\u202eend`},
		});
		trace({ nativeDecisions: [allow.result?.outcome, reject.result?.outcome] });
		textReply("native review complete", `answer-${turn}`);
		const idle = await nativeRequest("write_file");
		trace({ nativeIdle: idle.result?.outcome });
		return;
	}
	const decision = nativeRequest("write_file");
	const requestId = `peer-${next}`;
	nativeWatched.add(requestId);
	if (text === "native-cancel-withdraw" || text === "native-close-withdraw") {
		withdrawal = { requestId, when: text === "native-cancel-withdraw" ? "cancel" : "close" };
	}
	if (text === "native-idle" || text === "native-reverse") {
		const marker = join(dirname(process.argv[2]), "cancel-native-review");
		while (!existsSync(marker)) await sleep(10);
		if (text === "native-reverse") send({method:"$/cancel_request", params:{requestId}});
		else update("state_update", {state:"idle", stopReason:"cancelled"});
	}
	const result = await decision;
	trace({ nativeCancelled: result.error?.code ?? result.result?.outcome?.outcome });
	if (!["native-local", "native-idle", "native-cancel-withdraw", "native-close-withdraw", "native-correlate"].includes(text))
		textReply("native finished", `answer-${turn}`);
}

function textReply(text, messageId) {
	update("agent_message_chunk", { messageId, content: {type:"text", text} });
	update("state_update", {state:"idle", stopReason:"end_turn"});
}
async function prompt(id, params) {
	const text = params.prompt[0].text;
	cancelled = false;
	const messageId = text==="repeat" ? "input-1" : `input-${++turn}`;
	const blocks = params.prompt.some((block) => block.type === "image") ? params.prompt : undefined;
	trace({ prompt: text, blocks });
	send({id, result:{messageId}});
	update("user_message", {messageId, content:params.prompt});
	update("state_update", {state:"running"});
	if (text.startsWith("/compact")) {
		const report = (fields) => update("compaction_update", { compactionId: `compact-${turn}`, ...fields });
		const how = process.env.PI_ACP_LOAN_COMPACT;
		if (how === "later") {
			// Kimi 2.10.2: it answers, ends its turn, and only then compacts.
			textReply("Context compaction started", `answer-${turn}`);
			busy = true;
			report({ status: "in_progress" });
			await sleep(400);
			busy = false;
			update("agent_message_chunk", { messageId: "compaction-note", content: { type: "text", text: "Compaction completed." } });
			update("usage_update", { used: 43851, size: 200000 });
			return report({ status: "completed" });
		}
		if (how === "endless") {
			textReply("Context compaction started", `answer-${turn}`);
			return report({ status: "in_progress" });
		}
		if (how !== "silent" && how !== "unreported") report({ status: "in_progress" });
		if (how === "bare") report({ status: "completed" });
		if (["completed", "bare", "unreported"].includes(how)) update("usage_update", { used: 43851, size: 200000 });
		if (how === "failed") report({ status: "failed", error: "not enough to compact" });
		if (how === "completed") {
			update("compaction_summary_chunk", { compactionId: `compact-${turn}`, content: { type: "text", text: "DONOR " } });
			update("compaction_summary_chunk", { compactionId: `compact-${turn}`, content: { type: "text", text: "SUMMARY" } });
			report({ status: "completed" });
		}
		return update("state_update", { state: "idle", stopReason: "end_turn" });
	}
	if (text.startsWith("plain")) update("usage_update", { used: 58951, size: 200000 });
	if (text.startsWith("plain")) return textReply(`answer to ${text}`, `answer-${turn}`);
	if(text==="correction"){
 update("tool_call_update",{toolCallId:"observe-1",title:"corrected"});
 return textReply("ok","correction");
 }
 if (text==="control"){
 update("tool_call_update",{toolCallId:"active",name:"write",status:"in_progress",capabilities:{cancel:{}}});
 return;
 }
 if (text.startsWith("inspect") || text==="repeat") {
 const toolCallId="observe-"+turn;
 const usage={inputTokens:7,outputTokens:2,totalTokens:12,cachedReadTokens:2,thoughtTokens:1};
 const report = fields=>update("tool_call_update",{toolCallId,...fields});
 update("usage_update",{used:60,size:100,cost:{amount:2,currency:"USD"}});
 report({name:"write",rawInput:{path:"not-local.txt"},status:"in_progress",locations:[{path:"p"}],capabilities:{cancel:{}},_meta:claim("write",{requestId:"missing"})});
 update("tool_call_content_chunk",{toolCallId,content:{type:"diff",changes:[{operation:"modify",path:"/p"}],patch:{format:"git_patch",text:"+new"}}});
 report({rawOutput:{error:"denied"},status:"failed",capabilities:null,_meta:{"roger/mcp":null}});
 update("usage_update",{used:70,cost:{amount:3,currency:"USD"},_meta:{"roger/workUsage":{messageId,usage:{...usage,totalTokens:99}}}});
 update("agent_message_chunk",{messageId:"a",content:{type:"text",text:"done"}});
 update("state_update",{state:"idle",stopReason:"end_turn",...(text!=="inspect-fallback"&&{usage})});
 report({title:"late"});
 return;
}
if(text.startsWith("linked-")){
 const toolCallId="linked";
 const requestId="mcp-"+(next+1);
 const providerToolCallId=text==="linked-alias" ? "provider-7" : undefined;
 const report=()=>update("tool_call_update",{toolCallId,name:"write",status:"in_progress",_meta:{...claim("write",{requestId}),providerToolCallId}});
 if(text==="linked-first")report();
 const result=await mcp("tools/call",{name:"write",arguments:{path:"only-once.txt",content:"linked"}},{sessionId,toolCallId:providerToolCallId ?? toolCallId});
 if(text!=="linked-first")report();
 update("tool_call_update",{toolCallId,status:"completed",rawOutput:{text:"linked"}});
 update("state_update",{state:"idle",stopReason:"end_turn",usage:{inputTokens:3,outputTokens:2,totalTokens:5}});
 trace({linked:!!result.result});
 return;
}
if (text.startsWith("native-")) return nativePrompt(text);
if (text === "background-job" || text === "stdout-only") {
 const answer = await mcp("tools/call", {name:"bash", arguments:{command:text}});
 trace({bash: text, reply:answer.result?.result ?? answer.result?.error ?? answer.error});
 return textReply("done", `answer-${turn}`);
}
if (text === "subagent") {
	const write = (whose, path) => mcp("tools/call", { name: "write", arguments: { path, content: "from Pi" } }, { sessionId: whose, toolCallId: `call-${path}` });
	trace({ stranger: (await write("child", "too-early.txt")).result?.error?.code });
	update("subagent_update", { sessionId: "child", title: "Scout", state: { state: "running" } });
	trace({ child: (await write("child", "child.txt")).result?.result?.isError });
	trace({ stranger: (await write("nobody", "nobody.txt")).result?.error?.code });
	return textReply("sub-agent done", `answer-${turn}`);
}
	const args = {path:`${text}.txt`, content:"from Pi"};
	const unrelated = await permission("write", args);
	trace({ unrelated: unrelated.result?.outcome });
	if (!server) return textReply("no loan", `answer-${turn}`);
	const discovery = (await mcp("server/discover", {})).result?.result;
	const listing = (await mcp("tools/list", {})).result?.result;
	const inventory = listing?.tools;
	if (text.startsWith("codemode-"))trace({description:inventory?.find(t=>t.name==="codemode")?.description});
trace({ inventory: inventory?.map((tool) => tool.name), hasWriteParameters: inventory?.[0]?.inputSchema?.properties?.path?.type === "string", toolsCapability: !!discovery?.capabilities?.tools });
	// Strict MCP 2026-07-28 clients need an explicit cache scope on both replies.
	trace({ cache: { discover: [discovery?.cacheScope, discovery?.ttlMs], list: [listing?.cacheScope, listing?.ttlMs] } });
	if (text.startsWith("codemode-")) {
		const marker = JSON.stringify(join(dirname(process.argv[2]), "marker.txt"));
		const target = JSON.stringify(join(dirname(process.argv[2]), "nested.txt"));
		const scripts = {
			"codemode-namespace": 'try{return await tools.lab.echo({})}catch{return "not lent"}',
 "codemode-list": "return JSON.stringify(ALL_TOOLS.map((t) => t.name).sort())",
			"codemode-self": 'try { void tools.codemode; return "present"; } catch (e) { return "absent: " + e.message; }',
			"codemode-read": `const r = await tools.read({ path: ${marker} }); return "read:" + (typeof r === "string" ? r : JSON.stringify(r));`,
			"codemode-write": `try { await tools.write({ path: ${target}, content: "from codemode" }); return "wrote"; } catch (e) { return "blocked: " + (e && e.message ? e.message : String(e)); }`,
			"codemode-both": `const r = await tools.read({ path: ${marker} }); await tools.write({ path: ${target}, content: "from codemode" }); return "read:" + (typeof r === "string" ? r : JSON.stringify(r)) + ";wrote";`,
		};
		const call = mcp("tools/call", { name: "codemode", arguments: { code: scripts[text] } });
		const result = await call;
		trace({ returned: result.result?.result ?? result.result?.error ?? result.error ?? "no result" });
		textReply(result.result?.result?.isError ? "Pi veto" : "script done", `answer-${turn}`);
		return;
	}
	if (text === "tool-search") {
		trace({ beforeTools: inventory });
		const search = await mcp("tools/call", { name: "tool_search", arguments: { query: "deferred instrument" } });
		trace({ search: search.result?.result ?? search.result?.error ?? search.error ?? "no result" });
		const afterListing = (await mcp("tools/list", {})).result?.result?.tools;
		trace({ afterSearch: afterListing?.map((t) => t.name), afterTools: afterListing });
		const probe = await mcp("tools/call", { name: "probe", arguments: {} });
		trace({ probe: probe.result?.result ?? probe.result?.error ?? probe.error ?? "no result" });
		textReply("search done", `answer-${turn}`);
		return;
	}
	if (text === "late-namespace") {
		trace({ beforeTools: inventory });
		const result = await mcp("tools/call", { name: "codemode", arguments: { code: "return await tools.late.ping({})" } });
		const afterListing = (await mcp("tools/list", {})).result?.result?.tools;
		trace({ afterTools: afterListing, returned: result.result?.result ?? result.result?.error ?? result.error ?? "no result" });
		textReply("late done", `answer-${turn}`);
		return;
	}
	const wrongSession = await permission("mcp_pi_write", args, "wrong-session");
	trace({ wrongSession: wrongSession.result?.outcome });
	const lazy = await permission("call_mcp_tool", {ServerName:"pi",ToolName:"write",Arguments:args});
	trace({ lazy: lazy.result?.outcome });
	const approval = await permission("mcp_pi_write", { ...args, toolSummary: "Pi write" });
	trace({ approval: approval.result?.outcome });
	const unlisted = await mcp("tools/call", {name: "read", arguments: {path:"hidden.txt"}});
	trace({ unlistedRejected: !!unlisted.error || !!unlisted.result?.error || !!unlisted.result?.result?.isError });
	// The error a donor's tools/call failure carries: an inactive tool must stay -32602, never -32020.
	trace({ unlistedError: unlisted.error ?? unlisted.result?.error ?? null });
	// Park either the first call or the call after a tool result.
	if (process.env.PI_ACP_LOAN_STEERING !== "first") {
		const invalid = await mcp("tools/call", {name:"write", arguments:{}});
		trace({ invalidRejected: !!invalid.result?.result?.isError });
	}
	const call = mcp("tools/call", {name:"write", arguments:args});
	if (text === "correlate" || text === "correlate-clear") {
		const ask = async (label, toolCall, requestMeta) => {
			const reply = await request("session/request_permission", {
				sessionId, title: label, options: [{optionId:"allow", name:"Allow", kind:"allow_once"}],
				...(requestMeta && { _meta: requestMeta }),
				subject: {type:"tool_call", toolCall},
			});
			trace({ correlate: label, outcome: reply.result?.outcome?.outcome });
		};
		if (text === "correlate") {
			// Incremental trackers: name and arguments arrive in separate updates for one call ID.
   await ask("verified",{toolCallId:"c1",_meta:claim()});
 await ask("cleared",{toolCallId:"c1",_meta:{"roger/mcp":null}});
 await ask("unlent",{toolCallId:"c2",_meta:claim("read")});
 await ask("other-registration",{toolCallId:"c3",_meta:claim("write",{serverId:"different"})});
 await ask("server-only",{toolCallId:"c4",_meta:{"roger/mcp":{scope:"server",serverId:server.serverId,serverName:"pi"}}});
 await ask("prefix",{toolCallId:"c5",name:"mcp_pi_write"});
			await ask("bare-read", { toolCallId: "c6", name: "read" });
			await ask("bare-native", { toolCallId: "c7", name: "write_file" });
			await ask("other-server", { toolCallId: "c8", name: "mcp_other_write" });
			await ask("unknown-id", { toolCallId: "missing" });
			const result = await mcp("tools/call", { name: "write", arguments: args });
			trace({ returned: result.result?.result });
			textReply("correlated", `answer-${turn}`);
			return;
		}
		// A new turn forgets the previous turn's calls.
		await ask("stale-id", { toolCallId: "c1" });
		// A server-scoped approval names its server itself, so it needs no remembered call.
		await ask("live", {toolCallId:"c3",_meta:claim()});
		textReply("cleared", `answer-${turn}`);
		return;
	}
	if (text === "remote-cancel" || text === "reverse-cancel" || text === "cancel-withdraw" || text === "close-withdraw") {
		const requestId = `peer-${next}`;
		watched.add(requestId);
		if (text === "cancel-withdraw" || text === "close-withdraw") {
			withdrawal = { requestId, when: text === "cancel-withdraw" ? "cancel" : "close" };
		} else {
			const marker = join(dirname(process.argv[2]), "cancel-parked-call");
			while (!existsSync(marker)) await sleep(10);
			for (let i = 0; i < 2; i++) {
				if (text === "remote-cancel") update("state_update", {state:"idle", stopReason:"cancelled"});
				else send({method:"$/cancel_request", params:{requestId}});
			}
		}
		await call;
		if (text !== "reverse-cancel") return;
		// The donor gave up on one call only. It asks for the next while the first is still ending in the host.
		const after = await mcp("tools/call", { name: "write", arguments: { path: "next.txt", content: "from Pi" } });
		trace({ afterGivingUp: after.result?.result });
		textReply("went on", `answer-${turn}`);
		return;
	}
	const result = await call;
	if (cancelled || text === "cancel") return;
	trace({ returned: result.result?.result });
	textReply(result.result?.result?.isError ? "Pi veto" : "Pi accepted", `answer-${turn}`);
}
for await (const line of createInterface({ input: process.stdin })) {
	const {id, method, params, ...reply} = JSON.parse(line);
	if (method === "initialize") {
		if (params.capabilities?._meta?.["roger.toolPolicy"]) trace({ policy: params.capabilities._meta["roger.toolPolicy"] });
		if (params.capabilities?._meta?.["roger.elicitation"]) trace({ elicitMode: params.capabilities._meta["roger.elicitation"] });
		// A synthesized v1 peer and an in-place native v2 upgrade differ only by this marker (NC-CAP-01).
		const marker = process.env.PI_ACP_LOAN_SYNTH ? { "roger.synthesis": { from: 1 } } : {};
		const nativeCaps = process.env.PI_ACP_LOAN_NATIVE_PROFILE ? {_meta:{roger:{nativeMcpProfile:true}}} : {};
		const session = { mcp: { acp: {} }, prompt: { image: {} } };
		if (steering) session._meta = { "pi.sameTurnSteering": "messageId/1" };
		send({id,result:{protocolVersion:2,info:{name:"fixture",version:"1"},capabilities:{session,...nativeCaps}, _meta: marker}});
	} else if (method === "session/new") {
		// A donor that already read its registry refuses late native declarations once.
		if (process.env.PI_ACP_LOAN_REFUSE_NATIVE && !refusedNative
			&& params.mcpServers.some((s) => s.type !== "acp")) {
			refusedNative = true;
			trace({ refusedNative: params.mcpServers.map((s) => s.name) });
			send({id,error:{code:-32602,message:"mcpServers are accepted only on the first session/new"}});
			continue;
		}
		server = params.mcpServers.find((s) => s.type === "acp" && s.name === "pi");
		trace({ setup: true, loan: !!server, meta: params._meta });
		trace({ declared: params.mcpServers });
		send({id,result:{sessionId,configOptions:[model,thought], _meta: process.env.PI_ACP_LOAN_SYNTH ? { "roger.synthesis": { from: 1 } } : undefined}});
	} else if (method === "session/set_config_option") {
		if (params.configId !== "thought_level") throw new Error("Unexpected fixture option");
		thought.currentValue = params.value;
		trace({ thought: params.value });
		send({id,result:{configOptions:[model,thought]}});
	} else if (method === "session/prompt" && steering && params._meta?.["pi.sameTurnSteering"]) {
		trace({ steer: params.prompt[0].text, target: params._meta["pi.sameTurnSteering"] });
		send({ id, result: { messageId: "inserted" } });
		update("user_message", { messageId: "inserted", content: params.prompt });
	} else if (method === "session/prompt" && busy) {
		trace({ refused: params.prompt[0].text });
		send({ id, error: { code: -32600, message: "Invalid request: another turn is already in progress", data: { code: "turn.agent_busy" } } });
	} else if (method === "session/prompt") {
		if (process.env.PI_ACP_LOAN_COMPACT && turn === 0 && process.env.PI_ACP_LOAN_COMPACT !== "absent")
			update("available_commands_update", { availableCommands: [{ type: "command", name: "compact", description: "Free up context", ...(process.env.PI_ACP_LOAN_COMPACT !== "bare" && { input: { type: "text", hint: "what to keep" } }) }] });
		void prompt(id,params).catch((error) => { console.error(error); process.exit(1); });
	}else if(method==="tool_call/cancel"){
 trace({cancelTool:params});
 send({id,result:{}});
 update("tool_call_update",{toolCallId:"active",capabilities:null,status:"cancelled"});
 textReply("cancelled action","finished");
 } else if (method === "session/cancel") {
		cancelled = true;
		trace({ cancel: true });
		if (withdrawal?.when === "cancel") {
			send({method:"$/cancel_request", params:{requestId:withdrawal.requestId}});
			withdrawal = undefined;
		}
		update("state_update", {state:"idle", stopReason:"cancelled"});
	} else if (method === "session/close") {
		if (withdrawal?.when === "close") send({method:"$/cancel_request", params:{requestId:withdrawal.requestId}});
		trace({ closeWithdrawn: withdrawal?.requestId });
		withdrawal = undefined;
		send({id,result:{}});
	} else if (!method) {
		if (watched.has(id)) trace({ remoteCancelReply: reply.error?.code ?? reply.result?.error?.code });
		if (nativeWatched.has(id)) trace({ nativeReply: reply.error?.code ?? reply.result?.outcome?.outcome });
		if (pending.has(id)) {
			pending.get(id)(reply);
			pending.delete(id);
		}
	}
}
