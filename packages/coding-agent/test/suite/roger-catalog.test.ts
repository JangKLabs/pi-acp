import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listModels } from "../../src/cli/list-models.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import {
	findInitialModel,
	resolveCliModel,
	resolveModelScopeFromModels,
	resolveModelScopeWithDiagnostics,
} from "../../src/core/model-resolver.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import acp from "../../src/extensions/acp/index.ts";
import { Discovery } from "../../src/extensions/roger/discovery.ts";
import roger from "../../src/extensions/roger/index.ts";
import { ModelSelectorComponent } from "../../src/modes/interactive/components/model-selector.ts";
import { getModelProviderLabel } from "../../src/modes/interactive/model-search.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, getAssistantTexts, type Harness } from "./harness.ts";

const agy = {
	key: "agy/hydrogen",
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
	key: "acpx/muse/hydrogen",
	target: "muse",
	harness: "muse",
	harness_label: "Muse",
};
const muse2 = { ...muse, key: "muse/hydrogen", acp_version: 2, display_name: "Gemini 4 Hydrogen (preferred)" };
const neon = { ...agy, key: "agy/gemini-4-neon", model_id: "gemini-4-neon", display_name: "Gemini 4 Neon" };
const refused = [
	{ ...agy, key: "agy/unavailable", model_id: "unavailable", display_name: "Unavailable" },
	{
		key: "codex/gpt-6.3-astra",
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
	let registered: Map<string, { provider: string; id: string; explicitOnly?: boolean }>;
	let selector: ModelSelectorComponent | undefined;

	beforeAll(() => initTheme("dark"));
	beforeEach(async () => {
		setKeybindings(new KeybindingsManager());
		dir = mkdtempSync(join(tmpdir(), "pi-roger-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
		vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
		writeFileSync(join(dir, "closed"), "");
		vi.stubEnv("PI_ACP_TEST_ACP_CLOSE", join(dir, "closed"));
		vi.stubEnv("FIXTURES", fileURLToPath(new URL("../fixtures/", import.meta.url)));
		const direct = JSON.stringify({ direct: { cwd: dir, command: [process.execPath] } });
		vi.stubEnv("PI_ACP_AGENTS", direct);
		vi.stubEnv("PI_ACP_V1_AGENTS", direct);
		writeFileSync(
			join(dir, "loan-peer.mjs"),
			readFileSync(new URL("../fixtures/acp-pi-loan-agent.mjs", import.meta.url), "utf8").replaceAll(
				'"fixture"',
				'"gemini-4-neon"',
			),
		);
		writeFileSync(
			join(dir, "roger.json"),
			JSON.stringify({
				piTools: { "acp1/agy": [] },
				defaultPiTools: ["read"],
				toolPolicy: { agy: { deny: ["bash"] } },
				elicitation: { agy: "text" },
			}),
		);
		registered = new Map();
		writeFileSync(join(dir, "pinned"), JSON.stringify({ version: 1, models: [agy, ...refused] }));
		writeFileSync(join(dir, "catalog"), JSON.stringify({ version: 1, models: [agy, muse, muse2, ...refused] }));
		writeFileSync(
			join(dir, "roger"),
			`#!/bin/sh
D="$PI_ACP_CODING_AGENT_DIR"
case "$*" in
  'acp list --json --no-probe') echo "$$ $*" >> "$D/log"; exec cat "$D/pinned" ;;
  'acp list --json') echo "$$ $*" >> "$D/log"; exec cat "$D/catalog" ;;
  'acp list --json --target muse') echo "$$ $*" >> "$D/log"; exec cat "$D/target" ;;
  'acp list --json --target custom') echo "$$ $*" >> "$D/log"; exec cat "$D/custom-target" ;;
  'acp list --json --target grok') echo "$$ $*" >> "$D/log"; exec cat "$D/grok-target" ;;
  'acp list --json --target codex') echo "$$ $*" >> "$D/log"; exec cat "$D/codex-target" ;;
  'acp list --json --target agy --candidate gemini-4-carbon') echo "$$ $*" >> "$D/log"; exec cat "$D/candidate" ;;
  'acp open --agent-default agy/default') echo "$$ $*" >> "$D/log"; exec node "$FIXTURES/acp-session-options-agent.mjs" "$D/wire" mode-only ;;
  'acp open agy/gemini-4-neon') echo "$$ $*" >> "$D/log"; exec node "$D/loan-peer.mjs" "$D/wire" ;;
  'acp open muse/fixture') echo "$$ $*" >> "$D/log"; exec node "$FIXTURES/acp-session-options-agent.mjs" "$D/wire" controls cold-effort ;;
  'acp agent --synthesize -- roger acp open remote/fixture') echo "$$ $*" >> "$D/log"; exec "$PI_ACP_TEST_ROGER_SYNTH_BIN" "$@" ;;
  'acp open remote/fixture') echo "$$ $*" >> "$D/log"; exec node "$FIXTURES/acp-synth-v1-agent.mjs" "$D" ;;
  'acp open codex/gpt-6.3-astra')
    echo "$$ $*" >> "$D/log"
    if [ -f "$D/codex-peer.mjs" ]; then exec node "$D/codex-peer.mjs" "$D/wire"; fi
    exec node "$FIXTURES/acp-agent.mjs" "$D/cancel" catalog ;;
  'acp open '*) echo "$$ $*" >> "$D/log"; exec node "$FIXTURES/acp-agent.mjs" "$D/cancel" catalog ;;
  *) echo discovery >> "$D/log"; exit 1 ;;
esac\n`,
			{ mode: 0o755 },
		);
		harness = await createHarness({
			extensionFactories: [
				acp,
				(pi) => {
					execCalls = vi.spyOn(pi, "exec").mock.calls;
					return roger({
						...pi,
						registerVirtualModel(model) {
							const { provider, id, explicitOnly } = model;
							registered.set(`${provider}/${id}`, { provider, id, explicitOnly });
							pi.registerVirtualModel(model);
						},
						unregisterVirtualModel(provider, id) {
							registered.delete(`${provider}/${id}`);
							pi.unregisterVirtualModel(provider, id);
						},
					});
				},
			],
		});
	});

	afterEach(async () => {
		selector?.dispose();
		selector = undefined;
		await harness?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness?.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	function log() {
		return readFileSync(join(dir, "log"), "utf8").trim().split("\n");
	}

	it("restores pinned rows before session start, then lists on demand and opens only the chosen target", async () => {
		const { session } = harness;
		const runtime = session.modelRuntime;
		const hydrogen = runtime.getModel("ACPx", "agy/hydrogen");
		expect(hydrogen).toMatchObject({ provider: "ACPx", name: "Gemini 4 Hydrogen" });
		expect(getModelProviderLabel(hydrogen!.provider)).toBe("ACPx");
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
			expect(rows).toMatch(/Gemini 4 Hydrogen.*Antigravity.*\[ACPx\]/);
			expect(rows).toMatch(/Gemini 4 Hydrogen \(preferred\).*Muse.*\[ACPx\]/);
			expect(rows).not.toMatch(/\[(?:roger|ACP[12])\]/);
		});
		expect(log()).toHaveLength(2);
		selector.handleInput(" muse");
		expect(stripAnsi(selector.render(140).join("\n"))).toContain("Model ID: ACPx/muse/hydrogen");
		selector.handleInput("\r");
		await selection;
		expect(log().at(-1)).toMatch(/ open muse\/hydrogen$/);
		const pid = Number(log().at(-1)!.split(" ")[0]);
		await session.prompt("first");
		await session.prompt("second");
		await session.setModel(runtime.getModel("ACPx", "agy/hydrogen")!);
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
		expect(readFileSync(join(dir, "closed"), "utf8")).toBe("test-session");
		await session.prompt("third");
		expect(getAssistantTexts(harness)).toEqual([
			"answer 1: hydrogen: first",
			"answer 2: hydrogen: second",
			expect.stringMatching(
				/^answer 1: hydrogen: Prior conversation.*answer 2: hydrogen: second.*Current request:\nthird$/s,
			),
		]);
		expect(log().map((line) => line.slice(line.indexOf(" ") + 1))).toEqual([
			"acp list --json --no-probe",
			"acp list --json",
			"acp open muse/hydrogen",
			"acp open agy/hydrogen",
		]);
		expect(harness.eventsOfType("tool_execution_start").map((e) => !!e.observation)).toEqual([true, true, true]);
	});

	it("registers versionless and ACPx-prefixed rows and opens the bare route", async () => {
		const { session } = harness;
		const modelRuntime = session.modelRuntime;
		writeFileSync(
			join(dir, "catalog"),
			JSON.stringify({ version: 1, models: [neon, { ...refused[1], key: "acpx/codex/gpt-6.3-astra" }] }),
		);
		await session.bindExtensions({ uiContext: createTestUiContext() });
		await modelRuntime.refreshPickerModels(new AbortController().signal);
		expect(
			modelRuntime
				.getModels("ACPx")
				.map((m) => m.id)
				.sort(),
		).toEqual(["agy/gemini-4-neon", "codex/gpt-6.3-astra", "direct"]);
		expect([...registered.values()].filter((row) => !row.explicitOnly)).toHaveLength(2);
		expect(registered.get("ACPx/agy/gemini-4-neon")).toMatchObject({ explicitOnly: false });
		expect(registered.get("ACPx/codex/gpt-6.3-astra")).toMatchObject({ explicitOnly: false });
		writeFileSync(
			join(dir, "codex-peer.mjs"),
			readFileSync(join(dir, "loan-peer.mjs"), "utf8").replaceAll('"gemini-4-neon"', '"gpt-6.3-astra"'),
		);
		await session.setModel(modelRuntime.getModel("ACPx", "codex/gpt-6.3-astra")!);
		expect(log().at(-1)).toMatch(/ open codex\/gpt-6\.3-astra$/);
		const wire = readFileSync(join(dir, "wire"), "utf8");
		expect(wire).toContain('"setup":true,"loan":true');
		expect(wire).not.toContain('"policy"');
	});

	it("prefers the bare catalog row and registers only ACPx", async () => {
		const { session } = harness;
		const modelRuntime = session.modelRuntime;
		const id = "agy/gemini-4-neon";
		writeFileSync(
			join(dir, "catalog"),
			JSON.stringify({
				version: 1,
				models: [neon, { ...neon, key: `acpx/${id}`, acp_version: 2, display_name: "Prefixed row" }],
			}),
		);
		await session.bindExtensions({ uiContext: createTestUiContext() });
		await modelRuntime.refreshPickerModels(new AbortController().signal);
		expect([...registered.values()].filter((row) => row.id === id)).toEqual([
			{ provider: "ACPx", id, explicitOnly: false },
			{ provider: "acpx", id, explicitOnly: true },
		]);
		expect(modelRuntime.getModel("ACPx", id)).toMatchObject({ provider: "ACPx", id, name: neon.display_name });
		for (const provider of ["roger", "ACP1", "ACP2"]) {
			expect(modelRuntime.getModel(provider, id)).toBeUndefined();
		}
		for (const [provider, modelId] of [
			["ACPx", id],
			["acpx", id],
			["acp", "direct"],
			["acpx", "direct"],
			["acp-v1", "direct"],
		]) {
			const model = modelRuntime.getModel(provider, modelId);
			expect(model).toMatchObject({ provider, id: modelId });
			const saved = await findInitialModel({
				modelRuntime,
				scopedModels: [],
				isContinuing: false,
				defaultProvider: provider,
				defaultModelId: modelId,
			});
			const cli = resolveCliModel({ modelRuntime, cliModel: `${provider}/${modelId}` });
			const scoped = resolveModelScopeFromModels([`${provider}/${modelId}`], modelRuntime.getModels()).scopedModels;
			expect(cli.model).toEqual(model);
			expect(saved.model).toEqual(model);
			expect(scoped[0]?.model).toEqual(model);
		}
		await session.setModel(modelRuntime.getModel("ACPx", id)!);
		expect(log().at(-1)).toMatch(/ open agy\/gemini-4-neon$/);
		// The per-target override disables the default loan on this connection.
		const wire = readFileSync(join(dir, "wire"), "utf8");
		expect(wire).toContain('"setup":true,"loan":false');
		expect(wire).toContain('"policy":{"deny":["bash"]}');
		expect(wire).toContain('"elicitMode":"text"');
	});

	it.skipIf(!process.env.PI_ACP_TEST_ROGER_SYNTH_BIN)(
		"synthesizes a remote wire v1 catalog row on its bare route",
		async () => {
			const { session } = harness;
			const runtime = session.modelRuntime;
			const id = "remote/fixture";
			writeFileSync(
				join(dir, "catalog"),
				JSON.stringify({
					version: 1,
					models: [{ ...agy, key: id, target: "remote", model_id: "fixture", transport: "remote" }],
				}),
			);
			await session.bindExtensions({ uiContext: createTestUiContext() });
			await runtime.refreshPickerModels(new AbortController().signal);
			await session.setModel(runtime.getModel("ACPx", id)!);
			await session.prompt("remote via ACPx");
			expect(getAssistantTexts(harness)).toEqual(["echo:remote via ACPx"]);
			expect(log()).toContainEqual(
				expect.stringMatching(/ acp agent --synthesize -- roger acp open remote\/fixture$/),
			);
		},
	);

	it.each([1, 2])("rejects an ACP%d-prefixed key without replacing the current catalog", async (version) => {
		const { session } = harness;
		const runtime = session.modelRuntime;
		await session.bindExtensions({ uiContext: createTestUiContext() });
		const pinned = runtime.getModel("ACPx", "agy/hydrogen");
		writeFileSync(
			join(dir, "catalog"),
			JSON.stringify({ version: 1, models: [{ ...neon, key: `acp${version}/${neon.key}`, acp_version: version }] }),
		);
		await expect(runtime.refreshPickerModels(new AbortController().signal)).rejects.toThrow(
			"Invalid ACPx catalog response",
		);
		expect(runtime.getModel("ACPx", "agy/hydrogen")).toBe(pinned);
		expect(runtime.getModel("ACPx", neon.key)).toBeUndefined();
	});

	it("shows one ACPx badge per route for the same agent from the environment, catalog and discovery", async () => {
		const { session } = harness;
		const runtime = session.modelRuntime;
		const row = { ...agy, key: "agy/direct", model_id: "direct", display_name: "direct" };
		writeFileSync(join(dir, "catalog"), JSON.stringify({ version: 1, models: [row] }));
		await session.bindExtensions({ uiContext: createTestUiContext() });
		await runtime.refreshPickerModels(new AbortController().signal);
		vi.spyOn(Discovery.prototype, "scan").mockResolvedValueOnce({
			servers: [
				{
					id: "listener",
					peer: "a".repeat(64),
					target: "b".repeat(64),
					local: false,
					version: 2,
					name: "direct",
					expires: Date.now() + 60_000,
					models: [{ id: "remote", name: "direct" }],
				},
			],
			offers: [],
		});
		await session.prompt("/discover");

		const ids = ["agy/direct", "direct", "remote"];
		for (const id of ids) {
			expect(runtime.getModel("ACPx", id)?.name).toBe("direct");
			expect(runtime.getModel("acpx", id)?.name).toBe("direct");
		}
		expect(runtime.getModel("acp", "direct")?.name).toBe("direct");
		expect(runtime.getProvider("acp")).toMatchObject({ id: "acp", name: "ACPx" });
		selector = new ModelSelectorComponent(
			{ requestRender() {} } as TUI,
			session.model,
			runtime,
			[],
			() => {},
			() => {},
			"direct",
		);
		const rows = stripAnsi(selector.render(140).join("\n"));
		expect(rows).toContain("direct [ACPx]");
		expect(rows).toContain("direct · Antigravity [ACPx]");
		expect(rows).toContain("remote (direct) [ACPx]");
		expect(rows.match(/\[ACPx\]/g)).toHaveLength(3);

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await listModels(runtime);
		const routes = log.mock.calls.map(([line]) => String(line).split(/\s+/, 2));
		expect(routes.filter(([provider]) => /^acp/i.test(provider))).toEqual(ids.map((id) => ["ACPx", id]));
	});

	it("lists only ACPx in extension pickers before and after refresh but keeps exact lookups", async () => {
		const { modelRegistry } = harness.session.extensionRunner.createContext();
		const pickerRows = () =>
			modelRegistry
				.getAvailable()
				.filter((model) => model.id === "agy/hydrogen" || model.id === "direct")
				.map((model) => `${model.provider}/${model.id}`)
				.sort();
		expect(pickerRows()).toEqual(["ACPx/agy/hydrogen", "ACPx/direct"]);
		await modelRegistry.refresh();
		expect(pickerRows()).toEqual(["ACPx/agy/hydrogen", "ACPx/direct"]);
		expect(modelRegistry.find("acpx", "agy/hydrogen")?.provider).toBe("acpx");
		expect(modelRegistry.find("acp-v1", "direct")?.provider).toBe("acp-v1");
	});

	it("omits migration aliases from the unscoped picker, model cycle and fallback snapshot", async () => {
		const { session } = harness;
		const runtime = session.modelRuntime;
		selector = new ModelSelectorComponent(
			{ requestRender() {} } as TUI,
			session.model,
			runtime,
			[],
			() => {},
			() => {},
			"direct",
		);
		const rows = stripAnsi(selector.render(140).join("\n"));
		expect(rows).toContain("direct [ACPx]");
		expect(rows).not.toMatch(/\[(?:acp|acpx|acp-v1)\]/);
		const visible = runtime.getAvailableSnapshot("fallback");
		expect(
			visible
				.filter((model) => ["ACPx", "acpx", "roger", "acp", "acp-v1", "ACP2", "ACP1"].includes(model.provider))
				.map((model) => model.provider),
		).toEqual(["ACPx", "ACPx", "ACPx", "ACPx"]);
		const key = (model: (typeof visible)[number]) => `${model.provider}/${model.id}`;
		const cycled: string[] = [];
		for (let i = 0; i < visible.length; i++) {
			const next = await session.cycleModel();
			if (next) cycled.push(key(next.model));
		}
		expect(cycled.sort()).toEqual(visible.map(key).sort());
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
			key: "claude/default",
			model_id: "default",
			harness: "claude",
			harness_label: "Claude",
			speed: { config_id: "fast", type: "boolean", current: false },
		};
		writeFileSync(join(dir, "catalog"), JSON.stringify({ version: 1, models: [row] }));
		const runtime = harness.session.modelRuntime;
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		await runtime.refreshPickerModels(new AbortController().signal);
		expect(runtime.getModel("ACPx", "claude/default")).toMatchObject({ input: ["text"], contextWindow: 0 });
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
			return runtime.getModel("ACPx", "muse/hydrogen");
		};
		expect(await refresh(12000)).toMatchObject({
			input: ["text", "image"],
			thinkingLevelMap: { high: "high", medium: null },
			contextWindow: 12000,
		});
		expect(await refresh(24000)).toMatchObject({ contextWindow: 24000 });
		expect(log().some((line) => line.includes(" open "))).toBe(false);
	});
	it("keeps a restored agent choice lazy and usable after a refresh adds a literal default", async () => {
		const { session } = harness;
		const runtime = session.modelRuntime;
		const notices: string[] = [];
		await session.bindExtensions({ uiContext: createTestUiContext({ notify: (text) => notices.push(text) }) });
		const literal = { ...agy, key: "agy/default", model_id: "default", display_name: "Literal" };
		const agent = { ...literal, agent_default: true, display_name: "Agent default" };
		writeFileSync(join(dir, "catalog"), JSON.stringify({ version: 1, models: [agent] }));
		await runtime.refreshPickerModels(new AbortController().signal);
		const id = "@agent/agy";
		const choice = runtime.getModel("ACPx", id)!;
		expect(choice.name).toBe("Agent default");
		const previousModel = session.model;
		session.agent.state.model = choice;
		await session.extensionRunner.emit({ type: "model_select", model: choice, previousModel, source: "restore" });
		writeFileSync(
			join(dir, "catalog"),
			JSON.stringify({ version: 1, models: [literal], restore_agent_defaults: ["agy"] }),
		);
		await runtime.refreshPickerModels(new AbortController().signal);
		expect(runtime.getModel("ACPx", "agy/default")?.name).toBe("Literal");
		expect(runtime.getAvailableSnapshot("fallback").some((m) => m.id === id)).toBe(false);
		const saved = await findInitialModel({
			modelRuntime: runtime,
			scopedModels: [],
			isContinuing: false,
			defaultProvider: "ACPx",
			defaultModelId: id,
		});
		expect(saved.model?.id).toBe(id);
		expect(log().some((line) => line.includes(" open "))).toBe(false);
		await session.prompt("/acpx-options");
		expect(notices.at(-1)).toBe("mode: default (default, review)");
		expect(log().at(-1)).toMatch(/ open --agent-default agy\/default$/);
		expect(session.messages).toEqual([]);
	});

	it.each(["muse/hydrogen", "@agent/muse", "@agent/muse:high"])(
		"looks up only the cold target for %s without dropping pinned siblings",
		async (id) => {
			const model = id.startsWith("@agent/")
				? { ...muse, key: "muse/default", model_id: "default", agent_default: true }
				: muse;
			writeFileSync(join(dir, "target"), JSON.stringify({ version: 1, models: [model] }));
			const probe = await createHarness({ extensionFactories: [(pi) => roger(pi, id)] });
			try {
				const runtime = probe.session.modelRuntime;
				expect(resolveCliModel({ modelRuntime: runtime, cliModel: `ACPx/${id}` }).model?.id).toBe(id.split(":")[0]);
				expect(runtime.getModel("ACPx", agy.key)?.id).toBe(agy.key);
				expect(
					log()
						.slice(1)
						.map((line) => line.slice(line.indexOf(" ") + 1)),
				).toEqual(["acp list --json --no-probe", "acp list --json --target muse"]);
			} finally {
				await probe.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				probe.cleanup();
			}
		},
	);

	it.each(["ACPx", "acpx", "aCpX"])(
		"rejects missing %s routes rather than choosing a similar name or custom ID",
		async (provider) => {
			const modelRuntime = harness.session.modelRuntime;
			for (const id of ["agy/hydro", "@agent/removed", "agy/Hydrogen"]) {
				for (const args of [{ cliProvider: provider, cliModel: id }, { cliModel: `${provider}/${id}` }]) {
					const resolved = resolveCliModel({ modelRuntime, ...args });
					expect(resolved.model).toBeUndefined();
					expect(resolved.error).toContain(id);
				}
				const saved = await findInitialModel({
					modelRuntime,
					scopedModels: [{ model: harness.getModel() }],
					isContinuing: false,
					defaultProvider: provider,
					defaultModelId: id,
				});
				expect(saved.model).toBeUndefined();
				expect(saved.fallbackMessage).toContain(id);
			}
		},
	);

	it("recognizes thinking shorthand only after testing the literal ACPx ID", () => {
		const modelRuntime = harness.session.modelRuntime;
		const cliModel = "ACPx/agy/hydrogen:high";
		expect(resolveCliModel({ modelRuntime, cliModel })).toMatchObject({
			model: { id: agy.key },
			thinkingLevel: "high",
		});
		const remove = modelRuntime.registerVirtualModel({
			provider: "ACPx",
			id: "agy/hydrogen:high",
			name: "Literal",
			route() {
				throw new Error("unused");
			},
		});
		try {
			const result = resolveCliModel({ modelRuntime, cliModel });
			expect(result.model?.id).toBe("agy/hydrogen:high");
			expect(result.thinkingLevel).toBeUndefined();
		} finally {
			remove();
		}
	});

	it.each(["settings", "session", "session with a physical response"])(
		"keeps a missing %s ACPx choice unselected until an explicit choice",
		async (source) => {
			const id = "@agent/removed";
			const sessionManager = SessionManager.inMemory(dir);
			if (source !== "settings") {
				sessionManager.appendModelChange("ACPx", id);
				sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
				if (source === "session with a physical response") {
					const model = harness.getModel();
					sessionManager.appendMessage({
						...fauxAssistantMessage("prior answer"),
						api: model.api,
						provider: model.provider,
						model: model.id,
					});
				}
				harness.settingsManager.setDefaultModelAndProvider("ACPx", agy.key);
			} else {
				harness.settingsManager.setDefaultModelAndProvider("ACPx", id);
			}
			const { session, modelFallbackMessage } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				sessionManager,
				settingsManager: harness.settingsManager,
				modelRuntime: harness.session.modelRuntime,
				resourceLoader: harness.session.resourceLoader,
			});
			try {
				expect(modelFallbackMessage).toContain(id);
				expect(session.model).toBeUndefined();
				await expect(session.prompt("do not send")).rejects.toThrow(id);
				expect(log()).toHaveLength(1);
				await session.setModel(harness.getModel());
				expect(session.model?.provider).toBe(harness.getModel().provider);
			} finally {
				session.dispose();
			}
		},
	);

	const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	function cliEnv() {
		return {
			HOME: dir,
			XDG_CONFIG_HOME: join(dir, "config"),
			XDG_STATE_HOME: join(dir, "state"),
			XDG_CACHE_HOME: join(dir, "cache"),
			PI_ACP_OFFLINE: "1",
			NODE_OPTIONS: `--import=${new URL("../../src/experimental/source-resolver.ts", import.meta.url).href}`,
		};
	}

	it.each(["--help", "--list-models"])(
		"does not diagnose an unprobed ACPx route with %s",
		(flag) => {
			const start = log().length;
			const result = spawnSync(process.execPath, [cliPath, "--model", "ACPx/muse/hydrogen", flag], {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, ...cliEnv() },
				timeout: 15_000,
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain(flag === "--help" ? "Usage:" : "agy/hydrogen");
			expect(result.stderr).not.toContain("muse/hydrogen");
			expect(log().slice(start)).toEqual([expect.stringMatching(/^\d+ acp list --json --no-probe$/)]);
		},
		20_000,
	);

	it("uses the offline provider catalog before the first prompt and rejects unavailable effort at selection", async () => {
		const id = "gemini-4-carbon";
		const key = `agy/${id}`;
		const model = `ACPx/${key}`;
		writeFileSync(join(dir, "pinned"), JSON.stringify({ version: 1, models: [{ ...agy, key, model_id: id }] }));
		const physical = harness.session.modelRuntime.getPhysicalModel("google-ai-ultra", id)!;
		const client = new RpcClient({ cliPath, cwd: dir, model, env: cliEnv() });
		const start = log().length;
		try {
			await client.start();
			expect(await client.getAvailableThinkingLevels()).toEqual(["low", "medium", "high"]);
			const state = await client.getState();
			expect(state.model).toMatchObject({
				provider: "ACPx",
				id: key,
				api: "pi-virtual",
				baseUrl: "",
				contextWindow: physical.contextWindow,
				maxTokens: physical.maxTokens,
			});
			await expect(client.setThinkingLevel("xhigh")).rejects.toThrow(/xhigh.*low, medium, high/);
			expect((await client.getState()).thinkingLevel).toBe(state.thinkingLevel);
		} finally {
			await client.stop();
		}
		for (const args of [[`${model}:xhigh`], [model, "--thinking", "xhigh"]]) {
			const run = spawnSync(process.execPath, [cliPath, "--model", ...args, "-p", "do not send"], {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, ...cliEnv() },
				timeout: 10000,
			});
			expect(run.status).toBe(1);
			expect(run.stderr).toMatch(/xhigh.*low, medium, high/);
		}
		expect(log().slice(start)).toEqual(Array(3).fill(expect.stringMatching(/ list --json --no-probe$/)));
	}, 30000);

	it("uses a local cold candidate only for an exact physical model and keeps it out of the picker", async () => {
		const id = "gemini-4-carbon";
		const key = `agy/${id}`;
		writeFileSync(join(dir, "pinned"), JSON.stringify({ version: 1, models: [] }));
		writeFileSync(
			join(dir, "candidate"),
			JSON.stringify({ version: 1, models: [], candidate: { ...agy, key, model_id: id } }),
		);
		const client = new RpcClient({ cliPath, cwd: dir, model: `ACPx/${key}`, env: cliEnv() });
		const start = log().length;
		try {
			await client.start();
			expect((await client.getState()).model).toMatchObject({ provider: "ACPx", id: key });
			expect(await client.getAvailableThinkingLevels()).toEqual(["low", "medium", "high"]);
			expect((await client.getAvailableModels()).some((m) => m.provider === "ACPx" && m.id === key)).toBe(false);
			expect(
				log()
					.slice(start)
					.map((line) => line.slice(line.indexOf(" ") + 1)),
			).toEqual(["acp list --json --no-probe", `acp list --json --target agy --candidate ${id}`]);
		} finally {
			await client.stop();
		}
	}, 20000);

	it.each([
		{ suffix: ":xhigh", args: [], expected: "xhigh" },
		{ suffix: ":xhigh", args: ["--thinking", "high"], expected: "high" },
		{ suffix: "", args: [], expected: "high" },
		{ suffix: "", args: ["--thinking", "minimal"], expected: "rejected" },
	])(
		"checks a cold CLI choice against live options: $suffix $args",
		async ({ suffix, args, expected }) => {
			const row = { ...muse, key: "muse/fixture", model_id: "fixture" };
			writeFileSync(join(dir, "target"), JSON.stringify({ version: 1, models: [row] }));
			writeFileSync(join(dir, "roger.json"), JSON.stringify({ defaultPiTools: [] }));
			const client = new RpcClient({ cliPath, cwd: dir, model: `ACPx/muse/fixture${suffix}`, args, env: cliEnv() });
			const wire = () =>
				readFileSync(join(dir, "wire"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
			try {
				await client.start();
				await client.promptAndWait("first");
				const blocked = expected === "rejected";
				if (blocked) {
					expect((await client.getMessages()).at(-1)).toMatchObject({
						stopReason: "error",
						errorMessage: expect.stringMatching(/minimal.*not offered/),
					});
					expect(wire().some((frame) => frame.prompt)).toBe(false);
					await client.setThinkingLevel("high");
					await client.promptAndWait("fresh only");
				}
				const level = blocked ? "high" : expected;
				expect(wire()).toEqual([
					{ setup: "session/new" },
					{ set: "model", type: "id", value: "fixture" },
					...(level === "high" ? [] : [{ set: "thought_level", type: "id", value: level }]),
					{ prompt: blocked ? "fresh only" : "first" },
					{ effort: level },
				]);
				expect((await client.getState()).thinkingLevel).toBe(level);
				expect((await client.getMessages()).at(-1)).toMatchObject({ stopReason: "stop", thinkingLevel: level });
			} finally {
				await client.stop();
			}
		},
		20_000,
	);

	it("rechecks an explicit CLI route on session replacement when Roger cannot cache the result", async () => {
		// The shim does not update its --no-probe snapshot after a successful targeted lookup.
		writeFileSync(join(dir, "target"), JSON.stringify({ version: 1, models: [muse] }));
		const client = new RpcClient({
			cliPath,
			cwd: dir,
			model: "ACPx/muse/hydrogen",
			args: ["--no-session"],
			env: cliEnv(),
		});
		const start = log().length;
		try {
			await client.start();
			const selected = { provider: "ACPx", id: "muse/hydrogen" };
			expect((await client.getState()).model).toMatchObject(selected);
			await client.newSession();
			expect((await client.getState()).model).toMatchObject(selected);
			writeFileSync(join(dir, "target"), JSON.stringify({ version: 1, models: [] }));
			await client.newSession();
			expect((await client.getState()).model).toBeUndefined();
			await expect(client.prompt("blocked")).rejects.toThrow("muse/hydrogen");
			const lookup = ["acp list --json --no-probe", "acp list --json --target muse"];
			expect(
				log()
					.slice(start)
					.map((line) => line.replace(/^\d+ /, "")),
			).toEqual([...lookup, ...lookup, ...lookup]);
		} finally {
			await client.stop();
		}
	}, 30_000);

	it("does not substitute a saved session model after a CLI override disappears", async () => {
		const sessionManager = SessionManager.inMemory(dir);
		sessionManager.appendModelChange("ACPx", agy.key);
		sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			sessionManager,
			modelRuntime: harness.session.modelRuntime,
			resourceLoader: harness.session.resourceLoader,
			settingsManager: harness.settingsManager,
			unavailableModelMessage: "ACPx route removed/model is unavailable",
		});
		try {
			expect(session.model).toBeUndefined();
			await expect(session.prompt("do not send")).rejects.toThrow("removed/model");
			expect(log()).toHaveLength(1);
		} finally {
			session.dispose();
		}
	});

	it("permits catalog fallback without launching a subprocess", async () => {
		const modelRuntime = harness.session.modelRuntime;
		const { provider } = harness.getModel();
		modelRuntime.unregisterProvider(provider);
		modelRuntime.unregisterVirtualModel("ACPx", "direct");
		modelRuntime.unregisterVirtualModel("acpx", "direct");
		await modelRuntime.refresh({ allowNetwork: false });
		const options = { modelRuntime, scopedModels: [], isContinuing: false };
		expect((await findInitialModel(options)).model).toMatchObject({ provider: "ACPx", id: "agy/hydrogen" });
		const saved = await findInitialModel({ ...options, defaultProvider: "ACPx", defaultModelId: "agy/hydrogen" });
		expect(saved.model).toMatchObject({ provider: "ACPx", id: "agy/hydrogen" });
		const legacySaved = await findInitialModel({
			...options,
			defaultProvider: "acpx",
			defaultModelId: "agy/hydrogen",
		});
		expect(legacySaved.model).toMatchObject({ provider: "acpx", id: "agy/hydrogen" });
	});

	it.each(refused)("rejects $key before prompting when the agent returns another currentValue", async (row) => {
		const { session } = harness;
		const notify = vi.fn();
		await session.bindExtensions({ uiContext: createTestUiContext({ notify }) });
		const model = session.modelRuntime.getModel("ACPx", `${row.target}/${row.model_id}`);
		expect(model).toMatchObject({ name: row.display_name, label: row.harness_label });
		await session.setModel(model!);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(`did not select ${row.model_id}`), "error");
		await session.prompt("do not send");
		expect(session.messages.at(-1)).toMatchObject({ stopReason: "error", retryable: false, content: [] });
		expect(log().filter((line) => line.includes("open"))).toEqual([
			expect.stringContaining(` open ${row.target}/${row.model_id}`),
		]);
	});

	it("resolves bare, prefixed, case-variant, and truly ambiguous CLI selections on paired ACPx/acpx routes", async () => {
		const modelRuntime = harness.session.modelRuntime;
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		const primary = modelRuntime.getModel("ACPx", "agy/hydrogen")!;
		const legacy = modelRuntime.getModel("acpx", "agy/hydrogen")!;
		expect(modelRuntime.isExplicitOnly(primary)).toBe(false);
		expect(modelRuntime.isExplicitOnly(legacy)).toBe(true);

		expect(resolveCliModel({ cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliProvider: "ACPx", cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliProvider: "acpx", cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(legacy);
		expect(resolveCliModel({ cliProvider: "ACPX", cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliModel: "ACPx/agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliModel: "acpx/agy/hydrogen", modelRuntime }).model).toEqual(legacy);
		expect(resolveCliModel({ cliModel: "ACPX/agy/hydrogen", modelRuntime }).model).toEqual(primary);

		const scoped = await resolveModelScopeWithDiagnostics(["agy/hydrogen"], modelRuntime);
		expect(scoped.diagnostics).toEqual([]);
		expect(scoped.scopedModels.map((entry) => entry.model)).toEqual([primary]);

		const lines: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		try {
			await listModels(modelRuntime);
		} finally {
			logSpy.mockRestore();
		}
		const output = lines.join("\n");
		expect(output).toContain("ACPx");
		expect(output).not.toMatch(/^(?:acpx|acp)\b/m);

		const unregisterOther = modelRuntime.registerVirtualModel({
			provider: "other-acp",
			id: "agy/hydrogen",
			name: "Other Hydrogen",
			route() {
				throw new Error("unused");
			},
			explicitOnly: false,
		});
		try {
			const ambiguous = resolveCliModel({ cliModel: "agy/hydrogen", modelRuntime });
			expect(ambiguous.model).toBeUndefined();
			expect(ambiguous.error).toContain("ambiguous across providers: ACPx/agy/hydrogen, other-acp/agy/hydrogen");
		} finally {
			unregisterOther();
		}
	});

	it("seeds unprobed picker targets from physical catalogs, resolves donor aliases, and lets refreshed store metadata override discovery snapshots", async () => {
		writeFileSync(
			join(dir, "pinned"),
			JSON.stringify({
				version: 1,
				models: [
					{
						key: "claude/opus",
						target: "claude",
						harness: "claude",
						harness_label: "Claude Agent",
						acp_version: 2,
						model_id: "opus",
						display_name: "Opus 5.5",
						transport: "local",
					},
					{
						key: "kimi/kimi-code/kimi-for-coding",
						target: "kimi",
						harness: "kimi",
						harness_label: "Kimi Code",
						acp_version: 1,
						model_id: "kimi-code/kimi-for-coding",
						display_name: "K2.8 Preview",
						transport: "local",
					},
					{
						key: "muse/muse-spark-1.3-contributor",
						target: "muse",
						harness: "muse",
						harness_label: "Muse Code",
						acp_version: 1,
						model_id: "muse-spark-1.3-contributor",
						display_name: "Muse Spark 1.3 Contributor",
						transport: "local",
					},
					{
						key: "agy/gemini-4-carbon",
						target: "agy",
						harness: "agy",
						harness_label: "Antigravity",
						acp_version: 1,
						model_id: "gemini-4-carbon",
						display_name: "Gemini Carbon",
						transport: "local",
						supports_images: true,
						input_modalities: ["text", "image"],
						thinking_levels: ["low"],
						context_window: 9999,
					},
					{
						key: "custom/unknown",
						target: "custom",
						harness: "custom",
						harness_label: "Custom",
						acp_version: 2,
						model_id: "unknown",
						display_name: "Unknown",
						transport: "local",
						thinking_levels: ["low", "high"],
					},
				],
				unprobed_targets: [
					{
						target: "grok",
						harness: "grok",
						harness_label: "Grok",
						acp_version: 1,
						allow_models: ["grok-4.7"],
					},
					{
						target: "codex",
						harness: "codex",
						harness_label: "Codex",
						acp_version: 2,
						exclude_models: ["gpt-5.6-*", "gpt-6-*", "gpt-6.1-*", "gpt-6.2-*"],
					},
					{
						target: "custom",
						harness: "custom-unseeded",
						harness_label: "Custom Unseeded",
						acp_version: 2,
					},
				],
			}),
		);
		writeFileSync(
			join(dir, "custom-target"),
			JSON.stringify({
				version: 1,
				models: [
					{
						key: "custom/probed",
						target: "custom",
						harness: "custom-unseeded",
						harness_label: "Custom Unseeded",
						acp_version: 2,
						model_id: "probed",
						display_name: "Probed Custom",
						transport: "local",
					},
				],
			}),
		);

		for (const [target, model_id] of [
			["grok", "grok-4.7"],
			["codex", "gpt-6.3-astra"],
		]) {
			const donor = { ...agy, key: `${target}/${model_id}`, target, harness: target, model_id };
			writeFileSync(
				join(dir, `${target}-target`),
				JSON.stringify({ version: 1, models: [{ ...donor, display_name: `Donor ${target}` }] }),
			);
		}

		const start = log().length;
		const seeded = await createHarness({
			extensionFactories: [acp, (pi) => roger(pi, undefined, harness.session.modelRuntime)],
		});
		try {
			await seeded.session.bindExtensions({ uiContext: createTestUiContext() });
			const runtime = seeded.session.modelRuntime;

			// Donor-named cached entries inherit canonical physical catalog metadata:
			const opusPhysical = runtime.getPhysicalModel("anthropic", "claude-opus-5-5")!;
			expect(runtime.getModel("ACPx", "claude/opus")).toMatchObject({
				contextWindow: opusPhysical.contextWindow,
				maxTokens: opusPhysical.maxTokens,
			});
			const kimiPhysical = runtime.getPhysicalModel("kimi-coding", "kimi-for-coding")!;
			expect(runtime.getModel("ACPx", "kimi/kimi-code/kimi-for-coding")).toMatchObject({
				contextWindow: kimiPhysical.contextWindow,
				maxTokens: kimiPhysical.maxTokens,
			});
			const sparkPhysical = runtime.getPhysicalModel("meta", "muse-spark-1.3")!;
			expect(runtime.getModel("ACPx", "muse/muse-spark-1.3-contributor")).toMatchObject({
				contextWindow: sparkPhysical.contextWindow,
				maxTokens: sparkPhysical.maxTokens,
			});

			// Physical catalog metadata wins over stale discovery snapshots on warm rows:
			const carbonPhysical = runtime.getPhysicalModel("google-ai-ultra", "gemini-4-carbon")!;
			expect(runtime.getModel("ACPx", "agy/gemini-4-carbon")).toMatchObject({
				contextWindow: carbonPhysical.contextWindow,
				maxTokens: carbonPhysical.maxTokens,
				thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: null },
			});

			// Discovery snapshot on an uncataloged model does not block pre-connect explicit effort selection:
			const unknownModel = runtime.getModel("ACPx", "custom/unknown")!;
			seeded.session.agent.state.model = unknownModel;
			expect(() => seeded.session.setThinkingLevel("xhigh")).not.toThrow();

			// The background pass probes every unprobed target; donor rows replace the filled ones.
			await vi.waitFor(() =>
				expect(
					["grok/grok-4.7", "codex/gpt-6.3-astra", "custom/probed"].map(
						(id) => runtime.getModel("ACPx", id)?.name,
					),
				).toEqual(["Donor grok", "Donor codex", "Probed Custom"]),
			);
			await runtime.refreshPickerModels(new AbortController().signal);
			expect(runtime.getModel("ACPx", "grok/grok-4.7")?.contextWindow).toBe(
				runtime.getPhysicalModel("xai", "grok-4.7")!.contextWindow,
			);
			expect(runtime.getModel("ACPx", "grok/grok-4.6")).toBeUndefined();
			expect(runtime.getModel("ACPx", "codex/gpt-6.3-astra")?.contextWindow).toBe(
				runtime.getPhysicalModel("openai-codex", "gpt-6.3-astra")!.contextWindow,
			);
			expect(runtime.getModel("ACPx", "custom/probed")?.name).toBe("Probed Custom");
			// Both the startup pass and the refresh probe all three: the fake roger never warms its cache.
			const calls = ["--no-probe", "--target codex", "--target custom", "--target grok"];
			expect(
				log()
					.slice(start)
					.map((line) => line.replace(/^\d+ acp list --json /, ""))
					.sort(),
			).toEqual([...calls, ...calls].sort());
		} finally {
			await seeded.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			seeded.cleanup();
		}
	});

	/** Cold-cache premise: --no-probe reports agy only as an unprobed target, with no models. */
	function coldFake(agyProbe: "ok" | "fail") {
		writeFileSync(
			join(dir, "pinned"),
			JSON.stringify({
				version: 1,
				models: [],
				unprobed_targets: [
					{ target: "agy", harness: "agy", harness_label: "Antigravity", acp_version: 1, exclude_models: [] },
				],
			}),
		);
		writeFileSync(join(dir, "agy-target"), JSON.stringify({ version: 1, models: [agy] }));
		writeFileSync(
			join(dir, "roger"),
			`#!/bin/sh
D="$PI_ACP_CODING_AGENT_DIR"
case "$*" in
  'acp list --json --no-probe') echo "$*" >> "$D/log"; exec cat "$D/pinned" ;;
  'acp list --json --target agy') echo "$*" >> "$D/log"; ${agyProbe === "ok" ? 'exec cat "$D/agy-target"' : "exit 1"} ;;
  'acp list --json') echo "$*" >> "$D/log"; ${agyProbe === "ok" ? 'exec cat "$D/agy-target"' : "exit 1"} ;;
  *) echo "$*" >> "$D/log"; exit 1 ;;
esac\n`,
			{ mode: 0o755 },
		);
	}

	it("cold no-parameter startup renders fast, then converges probe-only agy in the background", async () => {
		coldFake("ok");
		const start = log().length;
		const cold = await createHarness({ extensionFactories: [acp, (pi) => roger(pi)] });
		try {
			const runtime = cold.session.modelRuntime;
			// The fast --no-probe render has no agy row: nothing blocked startup on a probe.
			expect(runtime.getModel("ACPx", "agy/hydrogen")).toBeUndefined();
			expect(log().slice(start)[0]).toBe("acp list --json --no-probe");
			await vi.waitFor(() => expect(runtime.getModel("ACPx", "agy/hydrogen")).toBeDefined());
			expect(log().slice(start)).toEqual(["acp list --json --no-probe", "acp list --json --target agy"]);
		} finally {
			await cold.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			cold.cleanup();
		}
	});

	it("cold startup fills probe-only targets, then each donor probe replaces its own filled rows", async () => {
		const target = (name: string, allow?: string[]) => ({
			target: name,
			harness: name,
			harness_label: name,
			acp_version: 1,
			allow_models: allow,
		});
		const unprobed = [
			target("agy", ["gemini-4-carbon"]),
			target("codex", ["gpt-6.3-astra"]),
			target("grok", ["grok-4.7"]),
		];
		writeFileSync(join(dir, "pinned"), JSON.stringify({ version: 1, models: [], unprobed_targets: unprobed }));
		writeFileSync(join(dir, "agy-target"), JSON.stringify({ version: 1, models: [agy] }));
		// Like kimi: a probe that succeeds with no models and leaves no cache entry behind.
		writeFileSync(join(dir, "grok-target"), JSON.stringify({ version: 1, models: [] }));
		writeFileSync(
			join(dir, "roger"),
			`#!/bin/sh
D="$PI_ACP_CODING_AGENT_DIR"
echo "$*" >> "$D/log"
case "$*" in
  'acp list --json --no-probe') exec cat "$D/pinned" ;;
  'acp list --json --target '*) while [ -d "$D" ] && [ ! -f "$D/release" ]; do sleep 0.02; done; exec cat "$D/$5-target" ;;
  *) exit 1 ;;
esac\n`,
			{ mode: 0o755 },
		);
		const notify = vi.fn();
		const start = log().length;
		const calls = () => log().slice(start);
		const probes = () => calls().filter((line) => line.includes("--target"));
		const cold = await createHarness({
			extensionFactories: [acp, (pi) => roger(pi, undefined, harness.session.modelRuntime)],
		});
		try {
			await cold.session.bindExtensions({ uiContext: createTestUiContext({ notify }) });
			const runtime = cold.session.modelRuntime;
			const has = (id: string) => runtime.getModel("ACPx", id) !== undefined;
			const filled = ["agy/gemini-4-carbon", "codex/gpt-6.3-astra", "grok/grok-4.7"];
			// First render does not wait for any donor.
			expect(filled.map(has)).toEqual([true, true, true]);
			await vi.waitFor(() => expect(probes()).toHaveLength(2));
			// A picker opened and closed mid-probe starts no second probe and cancels none.
			const picker = new AbortController();
			const open = runtime.refreshPickerModels(picker.signal);
			await vi.waitFor(() => expect(calls().filter((line) => line.endsWith("--no-probe"))).toHaveLength(2));
			picker.abort();
			await open.catch(() => {});
			expect(probes().sort()).toEqual(["acp list --json --target agy", "acp list --json --target codex"]);
			writeFileSync(join(dir, "release"), "");
			// The donor lists hydrogen and not the filled-in carbon; an empty donor listing clears its rows.
			await vi.waitFor(() =>
				expect([has("agy/hydrogen"), has("agy/gemini-4-carbon"), has("grok/grok-4.7")]).toEqual([
					true,
					false,
					false,
				]),
			);
			// codex has no reply file, so its probe fails: the filled rows stay, with a warning.
			await vi.waitFor(() =>
				expect(notify).toHaveBeenCalledWith(expect.stringMatching(/codex could not be probed/), "warning"),
			);
			expect(has("codex/gpt-6.3-astra")).toBe(true);
			expect(probes()).toHaveLength(3);
			// Roger still calls grok unprobed; the refill must not bring back rows the donor denied.
			await runtime.refreshPickerModels(new AbortController().signal);
			expect([has("agy/hydrogen"), has("grok/grok-4.7"), has("codex/gpt-6.3-astra")]).toEqual([true, false, true]);
		} finally {
			await cold.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			cold.cleanup();
		}
	});

	it("a failed probe warns instead of silently omitting, and the next refresh retries it", async () => {
		coldFake("fail");
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const notify = vi.fn();
		const cold = await createHarness({ extensionFactories: [acp, (pi) => roger(pi)] });
		try {
			await cold.session.bindExtensions({ uiContext: createTestUiContext({ notify }) });
			const runtime = cold.session.modelRuntime;
			// The warning lands on the session UI once bound, else on stderr; either is honest.
			const warned = () =>
				errors.mock.calls.some((c) => String(c[0]).includes("could not be probed")) ||
				notify.mock.calls.some((c) => String(c[0]).includes("could not be probed"));
			await vi.waitFor(() => expect(warned()).toBe(true));
			expect(runtime.getModel("ACPx", "agy/hydrogen")).toBeUndefined();
			coldFake("ok");
			await runtime.refreshPickerModels(new AbortController().signal);
			expect(runtime.getModel("ACPx", "agy/hydrogen")).toBeDefined();
		} finally {
			errors.mockRestore();
			await cold.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			cold.cleanup();
		}
	});

	it("--list-models prints what the donor lists for a cold probe-only target", () => {
		coldFake("ok");
		const result = spawnSync(process.execPath, [cliPath, "--list-models"], {
			cwd: dir,
			encoding: "utf8",
			env: { ...process.env, ...cliEnv() },
			timeout: 15_000,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("agy/hydrogen");
		expect(result.stdout).not.toContain("agy/gemini");
	}, 20_000);

	it("--help documents ACPx statically, without any catalog call", async () => {
		const { printHelp } = await import("../../src/cli/args.ts");
		const out: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			out.push(args.map(String).join(" "));
		});
		const before = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : "";
		try {
			printHelp();
		} finally {
			logSpy.mockRestore();
		}
		const help = stripAnsi(out.join("\n"));
		expect(help).toContain("ACPx (donor harnesses via Roger)");
		expect(help).toContain("ACPx <target>/<model>");
		expect(help).toContain("roger acp list --json");
		expect(help).toContain("probe-only");
		expect(help).toContain("Authentication and configuration live with");
		expect(existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : "").toBe(before);
	});
});
