// Multi-session peer; the prompt trace distinguishes the conversation from summaries.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [wire] = process.argv.slice(2);
let count = 0;
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	appendFileSync(wire, JSON.stringify({ pid: process.pid, method, params }) + "\n");
	const reply = (result) => send({ id, result });
	const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
	const stop = (stopReason) => update({ sessionUpdate: "state_update", state: "idle", stopReason });
	if (method === "initialize")
		reply({
			protocolVersion: 2,
			info: { name: "fixture", version: "1" },
			capabilities: { session: { mcp: { acp: {} }, prompt: { image: {} } } },
		});
	else if (method === "session/new") reply({ sessionId: process.pid + "-" + ++count });
	else if (method === "session/resume") reply({});
	else if (method === "session/prompt") {
		const text = params.prompt.map((b) => b.text).join("\n");
		const summary = text.includes("structured context checkpoint") || text.includes("summarization assistant");
		if (summary && text.includes("reject-me")) {
			send({ id, error: { code: -32602, message: "fixture rejected summary" } });
			continue;
		}
		const messageId = String(id);
		reply({ messageId });
		update({ sessionUpdate: "user_message", messageId, content: params.prompt });
		update({ sessionUpdate: "state_update", state: "running" });
		if (summary && text.includes("disconnect-now")) {
			process.stdout.end(() => process.exit(0));
			break;
		}
		if (summary && text.includes("wait-for-cancel")) continue;
		update({
			sessionUpdate: "agent_message_chunk",
			messageId: "out-" + id,
			content: { type: "text", text: summary ? "SHORT-CHECKPOINT" : "remote-" + id },
		});
		if (!summary) update({ sessionUpdate: "usage_update", used: text.endsWith("threshold") ? 95 : 10, size: 100 });
		stop("end_turn");
	} else if (method === "session/cancel") stop("cancelled");
	else if (method === "session/close") reply({});
}
