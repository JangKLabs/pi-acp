import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import acp from "../../src/extensions/acp/index.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

describe("ACP virtual model families", () => {
	let harness: Harness;
	let cwd: string;

	afterEach(() => {
		harness.cleanup();
		rmSync(cwd, { recursive: true, force: true });
	});

	async function connect(mode = "v1") {
		cwd = mkdtempSync(join(tmpdir(), "pi-acp-v1-"));
		const fixture = (file: string) => fileURLToPath(new URL(`../fixtures/${file}`, import.meta.url));
		const command = [process.execPath, fixture("acp-v1-agent.mjs"), join(cwd, "cancelled"), mode];
		vi.stubEnv("PI_ACP_V1_AGENTS", JSON.stringify({ worker: { command, cwd } }));
		vi.stubEnv(
			"PI_ACP_AGENTS",
			JSON.stringify({ worker: { command: [process.execPath, fixture("acp-agent.mjs")], cwd } }),
		);
		harness = await createHarness({ extensionFactories: [acp] });
		const { session } = harness;
		const v1 = session.modelRuntime.getModel("acp-v1", "worker");
		expect(v1).toBeDefined();
		await session.setModel(v1!);
		return session;
	}

	it("runs the same alias in independent v1 and v2 sessions, without re-executing tools", async () => {
		const session = await connect();
		await session.prompt("first");
		expect(session.messages.at(-1)).toMatchObject({
			provider: "acp-v1",
			model: "worker",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "v1 summary" },
				{ type: "text", text: "v1 1: first" },
			],
		});
		await session.prompt("again");
		await session.setModel(session.modelRuntime.getModel("acp", "worker")!);
		await session.prompt("second");
		expect(session.messages.at(-1)).toMatchObject({ provider: "acp", model: "worker" });
		await session.setModel(session.modelRuntime.getModel("acp-v1", "worker")!);
		await session.prompt("back");
		expect(getAssistantTexts(harness)).toEqual(["v1 1: first", "v1 2: again", "answer 1: second", "v1 1: back"]);
		expect(harness.eventsOfType("tool_execution_start")).toHaveLength(0);
	});

	it("keeps anonymous thought and answer runs in arrival order", async () => {
		const session = await connect();
		await session.prompt("more");
		expect(session.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "v1 summary" },
				{ type: "text", text: "v1 1: more" },
				{ type: "thinking", thinking: "later" },
				{ type: "text", text: "final" },
			],
		});
	});

	it("streams before the v1 prompt reply and cancels the in-flight request", async () => {
		const session = await connect();
		const run = session.prompt("wait");
		await vi.waitFor(() =>
			expect(
				harness.eventsOfType("message_update").some((e) => e.assistantMessageEvent.type === "thinking_delta"),
			).toBe(true),
		);
		await session.abort();
		await run;
		expect(readFileSync(join(cwd, "cancelled"), "utf8")).toBe("v1-session");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
	});

	it("declines permissions and reads the stop reason from the v1 prompt reply", async () => {
		const session = await connect();
		await session.prompt("permission");
		expect(getAssistantTexts(harness)).toEqual(["cancelled"]);
		await session.prompt("limit");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "length" });
	});

	it.each(["mismatch", "drop"])("does not retry or fall back to v2 on %s", async (mode) => {
		const session = await connect(mode);
		await session.prompt(mode);
		expect(session.messages.at(-1)).toMatchObject({ provider: "acp-v1", stopReason: "error", retryable: false });
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
	});
});
