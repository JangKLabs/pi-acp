import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { findInitialModel } from "../../src/core/model-resolver.ts";
import roger from "../../src/extensions/roger/index.ts";
import { ModelSelectorComponent } from "../../src/modes/interactive/components/model-selector.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, getAssistantTexts, type Harness } from "./harness.ts";

const agy = {
	key: "acp1/agy/hydrogen",
	target: "agy",
	harness: "agy",
	harness_label: "Antigravity",
	acp_version: 1,
	model_id: "hydrogen",
	display_name: "Gemini 4 Hydrogen",
	transport: "local",
};
const muse = {
	...agy,
	key: "acp1/muse/hydrogen",
	target: "muse",
	harness: "muse",
	harness_label: "Muse",
};
const muse2 = { ...muse, key: "acp2/muse/hydrogen", acp_version: 2 };
const refused = [
	{ ...agy, key: "acp1/agy/unavailable", model_id: "unavailable", display_name: "Unavailable" },
	{
		key: "acp2/codex/gpt-6.3-astra",
		target: "codex",
		harness: "codex",
		harness_label: "Codex",
		acp_version: 2,
		model_id: "gpt-6.3-astra",
		display_name: "6.3 Astra",
		transport: "local",
	},
];

describe.skipIf(process.platform === "win32")("Roger direct picker", () => {
	let dir: string;
	let harness: Harness;
	let execCalls: Parameters<ExtensionAPI["exec"]>[];
	let selector: ModelSelectorComponent | undefined;

	beforeAll(() => initTheme("dark"));
	beforeEach(async () => {
		setKeybindings(new KeybindingsManager());
		dir = mkdtempSync(join(tmpdir(), "pi-roger-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
		vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
		writeFileSync(join(dir, "closed"), "");
		vi.stubEnv("PI_TEST_ACP_CLOSE", join(dir, "closed"));
		vi.stubEnv("FIXTURES", fileURLToPath(new URL("../fixtures/", import.meta.url)));
		writeFileSync(join(dir, "pinned"), JSON.stringify({ version: 1, models: [agy, ...refused] }));
		writeFileSync(join(dir, "catalog"), JSON.stringify({ version: 1, models: [agy, muse, muse2, ...refused] }));
		writeFileSync(
			join(dir, "roger"),
			`#!/bin/sh
D="$PI_CODING_AGENT_DIR"
case "$*" in
  'acp list --json --no-probe') echo "$$ $*" >> "$D/log"; exec cat "$D/pinned" ;;
  'acp list --json') echo "$$ $*" >> "$D/log"; exec cat "$D/catalog" ;;
  'acp open acp1/'*) echo "$$ $*" >> "$D/log"; exec node "$FIXTURES/acp-v1-agent.mjs" "$D/cancel" catalog ;;
  'acp open acp2/'*) echo "$$ $*" >> "$D/log"; exec node "$FIXTURES/acp-agent.mjs" "$D/cancel" catalog ;;
  *) echo discovery >> "$D/log"; exit 1 ;;
esac\n`,
			{ mode: 0o755 },
		);
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					execCalls = vi.spyOn(pi, "exec").mock.calls;
					return roger(pi);
				},
			],
		});
	});

	afterEach(async () => {
		selector?.dispose();
		selector = undefined;
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	function log() {
		return readFileSync(join(dir, "log"), "utf8").trim().split("\n");
	}

	it("restores pinned rows before session start, then lists on demand and opens only the chosen target", async () => {
		const { session } = harness;
		const runtime = session.modelRuntime;
		expect(runtime.getModel("ACP1", "agy/hydrogen")?.name).toBe("Gemini 4 Hydrogen");
		await session.bindExtensions({ uiContext: createTestUiContext() });
		expect(log()).toEqual([expect.stringMatching(/ list --json --no-probe$/)]);
		let selection: Promise<void> | undefined;
		selector = new ModelSelectorComponent(
			{ requestRender() {} } as TUI,
			session.model,
			runtime,
			[],
			(model) => {
				selection = session.setModel(model);
			},
			() => {},
			"hydrogen",
		);
		await vi.waitFor(() => {
			const rows = stripAnsi(selector!.render(140).join("\n"));
			expect(rows).toMatch(/Gemini 4 Hydrogen.*Antigravity.*\[ACP1\]/);
			expect(rows).toMatch(/Gemini 4 Hydrogen.*Muse.*\[ACP1\]/);
			expect(rows).toMatch(/Gemini 4 Hydrogen.*Muse.*\[ACP2\]/);
		});
		expect(log()).toHaveLength(2);
		selector.handleInput(" acp2");
		expect(stripAnsi(selector.render(140).join("\n"))).toContain("Model ID: ACP2/muse/hydrogen");
		selector.handleInput("\r");
		await selection;
		expect(log().at(-1)).toMatch(/ open acp2\/muse\/hydrogen$/);
		const pid = Number(log().at(-1)!.split(" ")[0]);
		await session.prompt("first");
		await session.prompt("second");
		await session.setModel(runtime.getModel("ACP1", "agy/hydrogen")!);
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
		expect(readFileSync(join(dir, "closed"), "utf8")).toBe("test-session");
		await session.prompt("third");
		expect(getAssistantTexts(harness)).toEqual([
			"answer 1: hydrogen: first",
			"answer 2: hydrogen: second",
			expect.stringMatching(
				/^v1 1: hydrogen: Prior conversation.*answer 2: hydrogen: second.*Current request:\nthird$/s,
			),
		]);
		expect(log().map((line) => line.slice(line.indexOf(" ") + 1))).toEqual([
			"acp list --json --no-probe",
			"acp list --json",
			"acp open acp2/muse/hydrogen",
			"acp open acp1/agy/hydrogen",
		]);
		expect(harness.eventsOfType("tool_execution_start").map((e) => !!e.observation)).toEqual([true, true, true]);
	});

	it("allows longer for an interactive probe than for startup's cached catalog", async () => {
		const { session } = harness;
		await session.bindExtensions({ uiContext: createTestUiContext() });
		const { signal } = new AbortController();
		await session.modelRuntime.refreshPickerModels(signal);
		expect(execCalls.filter(([command]) => command === "roger")).toEqual([
			[
				"roger",
				["acp", "list", "--json", "--no-probe"],
				expect.objectContaining({ signal: undefined, timeout: 1500 }),
			],
			[
				"roger",
				["acp", "list", "--json"],
				expect.objectContaining({ signal: expect.any(AbortSignal), timeout: 25_000 }),
			],
		]);
	});

	it("accepts a Claude boolean fast selector with no sibling capability fields", async () => {
		const row = {
			...muse2,
			target: "claude",
			key: "acp2/claude/default",
			model_id: "default",
			harness: "claude",
			harness_label: "Claude",
			speed: { config_id: "fast", type: "boolean", current: false },
		};
		writeFileSync(join(dir, "catalog"), JSON.stringify({ version: 1, models: [row] }));
		const runtime = harness.session.modelRuntime;
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		await runtime.refreshPickerModels(new AbortController().signal);
		expect(runtime.getModel("ACP2", "claude/default")).toMatchObject({ input: ["text"], contextWindow: 0 });
	});
	it("refreshes capabilities without a label change and keeps registration lazy", async () => {
		const runtime = harness.session.modelRuntime;
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		const row = {
			...muse2,
			supports_images: true,
			input_modalities: ["text", "image"],
			thinking_levels: ["low", "high"],
			speed: { type: "boolean", config_id: "fast", current: false },
			modes: [{ id: "safe", name: "Safe" }],
			context_window: 12000,
		};
		const refresh = async (size: number) => {
			writeFileSync(
				join(dir, "catalog"),
				JSON.stringify({ version: 1, models: [{ ...row, context_window: size }] }),
			);
			await runtime.refreshPickerModels(new AbortController().signal);
			return runtime.getModel("ACP2", "muse/hydrogen");
		};
		expect(await refresh(12000)).toMatchObject({
			input: ["text", "image"],
			thinkingLevelMap: { high: "high", medium: null },
			contextWindow: 12000,
		});
		expect(await refresh(24000)).toMatchObject({ contextWindow: 24000 });
		expect(log().some((line) => line.includes(" open "))).toBe(false);
	});
	it("permits catalog fallback without launching a subprocess", async () => {
		const modelRuntime = harness.session.modelRuntime;
		const { provider } = harness.getModel();
		modelRuntime.unregisterProvider(provider);
		await modelRuntime.refresh({ allowNetwork: false });
		const options = { modelRuntime, scopedModels: [], isContinuing: false };
		expect((await findInitialModel(options)).model?.id).toBe("agy/hydrogen");
		const saved = await findInitialModel({ ...options, defaultProvider: "ACP1", defaultModelId: "agy/hydrogen" });
		expect(saved.model?.id).toBe("agy/hydrogen");
	});

	it.each(refused)("rejects $key before prompting when the agent returns another currentValue", async (row) => {
		const { session } = harness;
		const notify = vi.fn();
		await session.bindExtensions({ uiContext: createTestUiContext({ notify }) });
		const model = session.modelRuntime.getModel(`ACP${row.acp_version}`, `${row.target}/${row.model_id}`);
		expect(model).toMatchObject({ name: row.display_name, label: row.harness_label });
		await session.setModel(model!);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(`did not select ${row.model_id}`), "error");
		await session.prompt("do not send");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "error", retryable: false, content: [] });
		expect(log().filter((line) => line.includes("open"))).toEqual([expect.stringContaining(` open ${row.key}`)]);
	});
});
