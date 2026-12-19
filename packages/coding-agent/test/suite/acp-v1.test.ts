import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import acp, { registerAgent } from "../../src/extensions/acp/index.ts";
import { acpV1 } from "../../src/extensions/acp/v1.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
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

	it.each([
		{ family: acpV1, file: "acp-v1-agent.mjs" },
		{ family: acpV2, file: "acp-agent.mjs" },
	])("selects the advertised model before prompting $family.name", async ({ family, file }) => {
		cwd = mkdtempSync(join(tmpdir(), "pi-acp-catalog-"));
		const fixture = fileURLToPath(new URL(`../fixtures/${file}`, import.meta.url));
		const launch = { command: process.execPath, args: [fixture, join(cwd, "cancelled"), "catalog"], cwd };
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					for (const modelId of ["hydrogen", "unavailable"]) {
						registerAgent(pi, family, modelId, { ...launch, modelId });
					}
				},
			],
		});
		const { session } = harness;
		await session.setModel(session.modelRuntime.getModel(family.provider, "hydrogen")!);
		await session.prompt("ping");
		expect(getAssistantTexts(harness)[0]).toContain("hydrogen: ping");
		await session.setModel(session.modelRuntime.getModel(family.provider, "unavailable")!);
		await session.prompt("do not send this to the default model");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "error", retryable: false });
	});

	it("registers both families on the same local Roger socket", async () => {
		cwd = mkdtempSync(join(tmpdir(), "pi-acp-local-"));
		const local = { peer: "local", dataDir: cwd, socket: join(cwd, "peer.sock"), cwd };
		const config = JSON.stringify({ worker: local });
		vi.stubEnv("PI_ACP_V1_AGENTS", config);
		vi.stubEnv("PI_ACP_AGENTS", config);
		harness = await createHarness({ extensionFactories: [acp] });
		const { modelRuntime } = harness.session;
		for (const provider of ["acp-v1", "acp", "acpx", "ACPx"]) {
			expect(modelRuntime.getModel(provider, "worker")).toMatchObject({ provider, name: "worker" });
			expect(modelRuntime.getProvider(provider)).toMatchObject({ id: provider, name: "ACPx" });
		}
		expect(modelRuntime.getAvailableSnapshot("fallback").filter((model) => model.id === "worker")).toMatchObject([
			{ provider: "ACPx", id: "worker" },
		]);
	});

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
		await session.setModel(session.modelRuntime.getModel("ACPx", "worker")!);
		await session.prompt("second");
		expect(session.messages.at(-1)).toMatchObject({ provider: "ACPx", model: "worker" });
		await session.setModel(session.modelRuntime.getModel("acp-v1", "worker")!);
		await session.prompt("back");
		expect(getAssistantTexts(harness)).toEqual([
			"v1 1: first",
			"v1 2: again",
			expect.stringMatching(/^answer 1: Prior conversation.*v1 2: again.*Current request:\nsecond$/s),
			expect.stringMatching(/^v1 1: Prior conversation.*\[User\]: second.*Current request:\nback$/s),
		]);
		expect(harness.eventsOfType("tool_execution_start").every((e) => !!e.observation)).toBe(true);
		expect(harness.eventsOfType("tool_execution_end").length).toBeGreaterThan(0);
	});

	it("keeps anonymous thought and answer runs in arrival order", async () => {
		const session = await connect();
		await session.prompt("more");
		const transitions = harness
			.eventsOfType("message_update")
			.map((e) => e.assistantMessageEvent.type)
			.filter((type) => type === "thinking_end" || type === "observed_tools" || type === "text_start");
		expect(transitions).toEqual([
			"thinking_end",
			"observed_tools",
			"observed_tools",
			"text_start",
			"thinking_end",
			"text_start",
		]);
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
