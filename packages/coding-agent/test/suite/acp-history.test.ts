import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerAgent } from "../../src/extensions/acp/index.ts";
import { sessionLedgerFile, sessionLedgerRoot } from "../../src/extensions/acp/session-ledger.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

let h: Harness, dir: string, wire: string;
const notify = vi.fn();
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "pi-acp-history-"));
	wire = join(dir, "wire");
	notify.mockClear();
	h = await createHarness({
		settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 10 } },
		tools: [
			{
				name: "echo",
				label: "Echo",
				description: "Return the history marker",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: `${".".repeat(2096)}result-marker` }], details: undefined };
				},
			},
		],
		initialActiveToolNames: ["echo"],
		extensionFactories: [
			(pi) =>
				void registerAgent(pi, acpV2, "history", {
					cwd: dir,
					capabilities: { supportsImages: true },
					command: process.execPath,
					args: [fileURLToPath(new URL("../fixtures/acp-history-agent.mjs", import.meta.url)), wire],
				}),
		],
	});
	await h.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ notify }) });
});
afterEach(async () => {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h.cleanup();
	rmSync(dir, { recursive: true, force: true });
});
const select = () => h.session.setModel(h.session.modelRuntime.getModel("ACPx", "history")!);
const frames = (method: string) =>
	readFileSync(wire, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.filter((f) => f.method === method);
const prompts = () => frames("session/prompt").map((f) => f.params);
const ledger = () => sessionLedgerFile(sessionLedgerRoot(), h.sessionManager.getSessionId());
const checkpoints = () =>
	h.sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === "acp.session");

it("seeds only the intervening native work, tool results and current attachments on native → ACP → native → ACP", async () => {
	const image = {
		type: "image" as const,
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
		mimeType: "image/png",
	};
	const worker = h.session.modelRuntime.getModel("ACPx", "history")!;
	h.session.setScopedModels([{ model: h.getModel() }, { model: worker }]);
	h.setResponses([
		fauxAssistantMessage("first-native"),
		fauxAssistantMessage([fauxToolCall("echo", {})]),
		fauxAssistantMessage("second-native"),
	]);
	await h.session.prompt("before", { images: [image] });
	expect((await h.session.cycleModel())?.model.id).toBe(worker.id);
	await h.session.prompt("now");
	expect((await h.session.cycleModel())?.model.id).toBe(h.getModel().id);
	await h.session.prompt("between");
	expect((await h.session.cycleModel())?.model.id).toBe(worker.id);
	await h.session.prompt("current", { images: [image] });
	await h.session.prompt("last");
	const [first, second, third] = prompts();
	expect(JSON.stringify(first.prompt)).toContain("before");
	expect(JSON.stringify(first.prompt)).toContain("first-native");
	expect(JSON.stringify(first.prompt)).not.toContain(image.data);
	const text = JSON.stringify(second.prompt);
	expect(text).toContain("between");
	expect(text).toContain("second-native");
	expect(text).toContain("result-marker");
	expect(text).not.toContain("first-native");
	expect(text).not.toContain("remote-");
	expect(second.prompt).toContainEqual(expect.objectContaining({ type: "image", data: image.data }));
	expect(third.prompt).toEqual([{ type: "text", text: "last" }]);
	expect(frames("session/new")).toHaveLength(1);
});
async function ready() {
	await select();
	await h.session.prompt("archived");
	await h.session.prompt("retained");
}
it("compacts on the existing transport in a tool-free session without reseeding the live conversation", async () => {
	await ready();
	const saved = readFileSync(ledger(), "utf8"),
		before = checkpoints();
	const result = await h.session.compact("focus-marker");
	expect(result.summary).toContain("SHORT-CHECKPOINT");
	const [main, summary] = frames("session/new");
	expect(frames("initialize")).toHaveLength(1);
	expect(summary.pid).toBe(main.pid);
	expect(main.params.mcpServers).toHaveLength(1);
	expect(summary.params.mcpServers).toEqual([]);
	const [one, , request] = prompts();
	expect(request.sessionId).not.toBe(one.sessionId);
	expect(JSON.stringify(request.prompt)).toContain("focus-marker");
	expect(JSON.stringify(request.prompt)).toContain("archived");
	expect(JSON.stringify(request.prompt)).toContain("retained");
	expect(JSON.stringify(request.prompt)).toContain("summarization assistant");
	expect(frames("session/close").map((f) => f.params.sessionId)).toEqual([request.sessionId]);
	expect(notify).toHaveBeenCalledWith(expect.stringMatching(/cannot.*(disable|suppress)/i), "warning");
	expect(readFileSync(ledger(), "utf8")).toBe(saved);
	expect(checkpoints()).toEqual(before);
	await h.session.prompt("after");
	await h.session.prompt("after-again");
	expect(prompts()[3].sessionId).toBe(one.sessionId);
	expect(prompts()[3].prompt).toEqual([{ type: "text", text: "after" }]);
	expect(prompts()[4].prompt).toEqual([{ type: "text", text: "after-again" }]);
});
it("summarizes even before the selected ACP endpoint has been opened, without writing a ledger", async () => {
	h.setResponses([fauxAssistantMessage("native-one"), fauxAssistantMessage("native-two")]);
	await h.session.prompt("native-a");
	await h.session.prompt("native-b");
	await select();
	await h.session.compact();
	expect(frames("session/new").map((f) => f.params.mcpServers)).toEqual([[]]);
	expect(frames("session/close")).toHaveLength(1);
	expect(existsSync(ledger())).toBe(false);
	expect(checkpoints()).toEqual([]);
});
it("closes the temporary session on a threshold summary", async () => {
	await ready();
	await h.session.prompt("threshold");
	await h.session.waitForIdle();
	expect(h.eventsOfType("compaction_end")).toMatchObject([
		{ reason: "threshold", result: { summary: "SHORT-CHECKPOINT" } },
	]);
	expect(frames("session/close")).toHaveLength(1);
	expect(prompts()).toHaveLength(4);
});
it.each(["reject-me", "wait-for-cancel"])(
	"closes only the summary on %s and retains the checkpoint",
	async (marker) => {
		await ready();
		const saved = readFileSync(ledger(), "utf8"),
			before = checkpoints();
		const result = h.session.compact(marker).catch((e) => e);
		if (marker === "wait-for-cancel") {
			await vi.waitFor(() => expect(prompts()).toHaveLength(3));
			h.session.abortCompaction();
		}
		expect(await result).toBeInstanceOf(Error);
		expect(prompts()).toHaveLength(3);
		const id = prompts()[2].sessionId;
		expect(frames("session/close").map((f) => f.params.sessionId)).toEqual([id]);
		if (marker === "wait-for-cancel") expect(frames("session/cancel").map((f) => f.params.sessionId)).toEqual([id]);
		expect(readFileSync(ledger(), "utf8")).toBe(saved);
		expect(checkpoints()).toEqual(before);
		await h.session.prompt("continue");
		expect(prompts()[3].sessionId).toBe(prompts()[0].sessionId);
	},
);

it("settles without resending when the endpoint drops after accepting the summary", async () => {
	await ready();
	const before = checkpoints();
	const result = h.session.compact("disconnect-now").catch((error) => error);
	const error = await result;
	expect(error).toBeInstanceOf(Error);
	expect(error.message).not.toMatch(/abort/i);
	expect(prompts()).toHaveLength(3);
	expect(checkpoints()).toEqual(before);
});
