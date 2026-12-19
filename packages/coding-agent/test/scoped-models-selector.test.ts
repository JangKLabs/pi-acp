import type { Api, Model } from "@earendil-works/pi-ai";
import { type AutocompleteProvider, setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { resolveCliModel, resolveModelScopeWithDiagnostics, type ScopedModel } from "../src/core/model-resolver.ts";
import { registerAgent } from "../src/extensions/acp/index.ts";
import { acpV2 } from "../src/extensions/acp/v2.ts";
import { registerRogerAgent } from "../src/extensions/roger/catalog.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/scoped-models-selector.ts";
import { SettingsSelectorComponent } from "../src/modes/interactive/components/settings-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

interface ModelState {
	id: string;
	name: string;
	enabled: boolean;
	rank?: number;
	label?: string;
}

function getMarkerStates(selector: ScopedModelsSelectorComponent, models: ModelState[]): boolean[] {
	const lines = stripAnsi(selector.render(120).join("\n")).split("\n");
	return models.map((model) => {
		const line = lines.find((candidate) => candidate.includes(`${model.id} [`));
		if (!line) throw new Error(`Expected rendered row for ${model.id}`);
		return line.slice(2).startsWith("✓ ");
	});
}

describe("scoped models selector", () => {
	let harness: Harness | undefined;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	async function createSelector(models: ModelState[], providerId?: string) {
		harness = await createHarness({ models, provider: providerId });
		const provider = harness.models[0].provider;
		const selector = new ScopedModelsSelectorComponent(
			{
				allModels: [...harness.models],
				enabledModelIds: models.filter((model) => model.enabled).map((model) => `${provider}/${model.id}`),
			},
			{
				onChange: (enabledModelIds) => {
					for (const model of models) {
						model.enabled = enabledModelIds === null || enabledModelIds.includes(`${provider}/${model.id}`);
					}
				},
				onPersist: () => {},
				onCancel: () => {},
			},
		);
		return selector;
	}

	it("shows the ACPx badge for ACPx and legacy acpx scoped models", async () => {
		const primary = await createSelector([{ id: "worker", name: "Worker", enabled: true }], "ACPx");
		expect(stripAnsi(primary.render(120).join("\n"))).toContain("worker [ACPx]");
		const legacy = await createSelector([{ id: "worker", name: "Worker", enabled: true }], "acpx");
		expect(stripAnsi(legacy.render(120).join("\n"))).toContain("worker [ACPx]");
	});

	// #5916
	it("shows model names that differ from the ID", async () => {
		const selector = await createSelector([
			{ id: "model-a", name: "Model A", enabled: true },
			{ id: "model-b", name: "Renamed B", enabled: true },
		]);
		const provider = harness!.models[0].provider;

		const rows = stripAnsi(selector.render(120).join("\n"))
			.split("\n")
			.map((line) => line.slice(4).trimEnd());
		expect(rows).toContain(`model-a [${provider}]`);
		expect(rows).toContain(`model-b (Renamed B) [${provider}]`);
	});

	it("marks every model after enabling all", async () => {
		const models = [
			{ id: "model-a", name: "Model A", enabled: true },
			{ id: "model-b", name: "Model B", enabled: false },
			{ id: "model-c", name: "Model C", enabled: false },
		];
		const selector = await createSelector(models);

		selector.handleInput("\x01");

		expect(models.map((model) => model.enabled)).toEqual([true, true, true]);
		expect(getMarkerStates(selector, models)).toEqual([true, true, true]);
		expect(stripAnsi(selector.render(120).join("\n"))).toContain("all enabled");
	});

	it("disables only the selected model after enabling all", async () => {
		const models = [
			{ id: "model-a", name: "Model A", enabled: true },
			{ id: "model-b", name: "Model B", enabled: false },
			{ id: "model-c", name: "Model C", enabled: false },
		];
		const selector = await createSelector(models);

		selector.handleInput("\x01");
		selector.handleInput("\r");

		expect(models.map((model) => model.enabled)).toEqual([false, true, true]);
		expect(getMarkerStates(selector, models)).toEqual([false, true, true]);
	});

	it("enables only the selected model after clearing all", async () => {
		const models = [
			{ id: "model-a", name: "Model A", enabled: true },
			{ id: "model-b", name: "Model B", enabled: true },
			{ id: "model-c", name: "Model C", enabled: true },
		];
		const selector = await createSelector(models);

		selector.handleInput("\x18");
		expect(models.map((model) => model.enabled)).toEqual([false, false, false]);
		expect(getMarkerStates(selector, models)).toEqual([false, false, false]);

		selector.handleInput("\r");
		expect(models.map((model) => model.enabled)).toEqual([true, false, false]);
		expect(getMarkerStates(selector, models)).toEqual([true, false, false]);
	});

	it("restores the all-enabled state after re-enabling the last disabled model", async () => {
		const models = [
			{ id: "model-a", name: "Model A", enabled: true },
			{ id: "model-b", name: "Model B", enabled: false },
			{ id: "model-c", name: "Model C", enabled: false },
		];
		const selector = await createSelector(models);

		selector.handleInput("\x01"); // enable all -> null
		selector.handleInput("\r"); // disable model-a; enabled models re-sort first: [b, c, a]
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B"); // move selection back to model-a
		selector.handleInput("\r"); // re-enable model-a

		expect(models.map((model) => model.enabled)).toEqual([true, true, true]);
		expect(getMarkerStates(selector, models)).toEqual([true, true, true]);
		expect(stripAnsi(selector.render(120).join("\n"))).toContain("all enabled");
	});

	it("shows model labels and orders search matches by rank", async () => {
		const selector = await createSelector([
			{ id: "z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M", name: "", enabled: true, rank: 3, label: "draft" },
			{ id: "unsloth/Qwen3.8-27B-GGUF:Q4_K_M", name: "", enabled: true, rank: 2, label: "same repo" },
		]);
		const provider = harness!.models[0].provider;

		// By score alone, the draft's earlier "qwen" wins.
		for (const char of "qwen") selector.handleInput(char);

		const rows = stripAnsi(selector.render(120).join("\n"))
			.split("\n")
			.filter((line) => line.includes(`[${provider}]`))
			.map((line) => line.slice(4).trimEnd());
		expect(rows).toEqual([
			`unsloth/Qwen3.8-27B-GGUF:Q4_K_M · same repo [${provider}]`,
			`z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M · draft [${provider}]`,
		]);
	});

	// Regression test for #12245: the /login fix applied to /scoped-models.
	it("selects the best match after typing a query, even after scrolling", async () => {
		const models = [
			{ id: "gpt-4o", name: "GPT-4o", enabled: true },
			{ id: "gpt-4o-mini", name: "GPT-4o mini", enabled: true },
			{ id: "claude", name: "Claude", enabled: true },
			{ id: "gemini", name: "Gemini", enabled: true },
		];
		const selector = await createSelector(models);

		for (let i = 0; i < 3; i++) selector.handleInput("\x1b[B");
		for (const char of "gpt-4o") selector.handleInput(char);
		selector.handleInput("\r");

		expect(models.map((model) => model.enabled)).toEqual([false, true, true, true]);
	});

	it("keeps the selection when a cursor key leaves the query unchanged", async () => {
		const models = [
			{ id: "gpt-4o", name: "GPT-4o", enabled: true },
			{ id: "gpt-4o-mini", name: "GPT-4o mini", enabled: true },
			{ id: "claude", name: "Claude", enabled: true },
		];
		const selector = await createSelector(models);

		for (const char of "gpt") selector.handleInput(char);
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[D"); // Left
		selector.handleInput("\r");

		expect(models.map((model) => model.enabled)).toEqual([true, false, true]);
	});

	it("renders a single ACPx row for paired registerRogerAgent routes, counts 1 provider, and canonicalizes legacy acpx scopes", async () => {
		let rogerPi!: ExtensionAPI;
		let unregisterSecond: (() => void) | undefined;
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					rogerPi = pi;
					registerRogerAgent(
						pi,
						"agy/hydrogen",
						{ cwd: process.cwd(), command: process.execPath, args: [] },
						"Gemini 4 Hydrogen",
					);
				},
			],
		});
		const modelRuntime = harness.session.modelRuntime;
		const { provider } = harness.getModel();
		modelRuntime.unregisterProvider(provider);
		await modelRuntime.refresh({ allowNetwork: false });

		const primary = modelRuntime.getModel("ACPx", "agy/hydrogen")!;
		const legacy = modelRuntime.getModel("acpx", "agy/hydrogen")!;
		expect(modelRuntime.isExplicitOnly(primary)).toBe(false);
		expect(modelRuntime.isExplicitOnly(legacy)).toBe(true);
		expect(resolveCliModel({ cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliModel: "hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliProvider: "ACPx", cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliProvider: "acpx", cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(legacy);
		expect(resolveCliModel({ cliProvider: "ACPX", cliModel: "agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliModel: "ACPx/agy/hydrogen", modelRuntime }).model).toEqual(primary);
		expect(resolveCliModel({ cliModel: "acpx/agy/hydrogen", modelRuntime }).model).toEqual(legacy);

		const unregisterCustom = modelRuntime.registerVirtualModel({
			provider: "custom",
			id: "agy/hydrogen",
			name: "Custom Hydrogen",
			route() {
				throw new Error("unused");
			},
			explicitOnly: false,
		});
		const ambiguous = resolveCliModel({ cliModel: "agy/hydrogen", modelRuntime });
		expect(ambiguous.model).toBeUndefined();
		expect(ambiguous.error).toContain("ambiguous across providers: ACPx/agy/hydrogen, custom/agy/hydrogen");
		unregisterCustom();
		await modelRuntime.refresh({ allowNetwork: false });

		const providerCounts: number[] = [];
		const setScopedModels = vi.fn((next: ScopedModel[]) => {
			context.session.scopedModels = next;
		});
		let enabledPatterns: string[] | undefined = ["acpx/agy/hydrogen"];
		let activeSelector: ScopedModelsSelectorComponent | undefined;
		let disposeSelector: (() => void) | undefined;
		const proto = InteractiveMode.prototype as unknown as {
			getCanonicalScopedModels(this: typeof context): ScopedModel[];
			updateAvailableProviderCount(this: typeof context): void;
			showModelsSelector(this: typeof context): void;
		};
		const context = {
			session: {
				modelRuntime,
				scopedModels: [] as ScopedModel[],
				setScopedModels,
			},
			settingsManager: {
				getEnabledModels: () => enabledPatterns,
				setEnabledModels: (next: string[] | undefined) => {
					enabledPatterns = next;
				},
			},
			footerDataProvider: {
				setAvailableProviderCount: (count: number) => providerCounts.push(count),
			},
			ui: { requestRender: vi.fn() },
			getCanonicalScopedModels() {
				return proto.getCanonicalScopedModels.call(this);
			},
			updateAvailableProviderCount() {
				return proto.updateAvailableProviderCount.call(this);
			},
			showStatus: vi.fn(),
			showSelector(
				build: (done: () => void) => {
					component: ScopedModelsSelectorComponent;
					focus: ScopedModelsSelectorComponent;
					dispose?: () => void;
				},
			) {
				const view = build(() => {});
				activeSelector = view.component;
				disposeSelector = view.dispose;
			},
		};

		try {
			proto.updateAvailableProviderCount.call(context);
			expect(providerCounts).toEqual([1]);

			const origRefresh = modelRuntime.refresh.bind(modelRuntime);
			let resolveRefresh!: () => void;
			let call = 0;
			const refreshSpy = vi.spyOn(modelRuntime, "refresh").mockImplementation(() => {
				if (call++ > 0) return origRefresh({ allowNetwork: false });
				return new Promise((resolve) => {
					resolveRefresh = async () => {
						resolve(await origRefresh({ allowNetwork: false }));
					};
				});
			});

			proto.showModelsSelector.call(context);
			expect(activeSelector).toBeInstanceOf(ScopedModelsSelectorComponent);
			const initialText = stripAnsi(activeSelector!.render(120).join("\n"));
			const initialHydrogenRows = initialText.split("\n").filter((line) => line.includes("agy/hydrogen"));
			expect(initialHydrogenRows).toHaveLength(1);
			expect(initialHydrogenRows[0]).toContain("✓ ");
			expect(initialHydrogenRows[0]).toContain("[ACPx]");
			expect(initialText).toContain("1/1 enabled");
			expect(initialText).not.toContain("unavailable");

			unregisterSecond = registerRogerAgent(
				rogerPi,
				"codex/gpt-6.3-astra",
				{ cwd: process.cwd(), command: process.execPath, args: [] },
				"GPT 6.3 Astra",
			);
			resolveRefresh();
			await vi.waitFor(() => {
				expect(stripAnsi(activeSelector!.render(120).join("\n"))).toContain("codex/gpt-6.3-astra");
			});
			const refreshedText = stripAnsi(activeSelector!.render(120).join("\n"));
			expect(refreshedText.split("\n").filter((line) => line.includes("agy/hydrogen"))).toHaveLength(1);
			expect(refreshedText.split("\n").filter((line) => line.includes("codex/gpt-6.3-astra"))).toHaveLength(1);
			expect(refreshedText).toContain("1/2 enabled");
			expect(refreshedText).not.toContain("unavailable");
			expect(context.session.scopedModels.map((entry) => `${entry.model.provider}/${entry.model.id}`)).toEqual([
				"ACPx/agy/hydrogen",
			]);
			expect(providerCounts.at(-1)).toBe(1);

			const settingsProto = InteractiveMode.prototype as unknown as {
				createBaseAutocompleteProvider(this: typeof completionContext): AutocompleteProvider;
				showSettingsSelector(this: typeof settingsContext): void;
			};
			const completionContext = {
				session: {
					modelRuntime,
					scopedModels: [] as ScopedModel[],
					promptTemplates: [],
					extensionRunner: { getRegisteredCommands: () => [] },
					resourceLoader: { getSkills: () => ({ skills: [] }) },
				},
				settingsManager: { getEnableSkillCommands: () => false },
				sessionManager: { getCwd: () => process.cwd() },
				skillCommands: new Map<string, string>(),
				fdPath: undefined,
			};
			const providerAutocomplete = settingsProto.createBaseAutocompleteProvider.call(completionContext);
			const modelCompletions =
				(
					await providerAutocomplete.getSuggestions(["/model "], 0, 7, {
						signal: new AbortController().signal,
						force: false,
					})
				)?.items ?? [];
			expect(modelCompletions.map((item) => item.value)).toEqual(["ACPx/agy/hydrogen", "ACPx/codex/gpt-6.3-astra"]);

			let openedSettings: SettingsSelectorComponent | undefined;
			let openedFocus: { handleInput?(data: string): void } | undefined;
			const settingsContext = {
				session: {
					modelRuntime,
					model: primary,
					autoCompactionEnabled: true,
					steeringMode: "one-at-a-time",
					followUpMode: "one-at-a-time",
					thinkingLevel: "off",
					getAvailableThinkingLevels: () => ["off"],
				},
				settingsManager: harness.session.settingsManager,
				themeController: {
					getThemeSelection: () => undefined,
					getTerminalTheme: () => undefined,
				},
				hideThinkingBlock: false,
				ui: { mode: "regular", requestRender: vi.fn() },
				showSelector(
					build: (done: () => void) => {
						component: SettingsSelectorComponent;
						focus: { handleInput?(data: string): void };
					},
				) {
					const view = build(() => {});
					openedSettings = view.component;
					openedFocus = view.focus;
				},
			};
			settingsProto.showSettingsSelector.call(settingsContext);
			expect(openedSettings).toBeInstanceOf(SettingsSelectorComponent);
			for (const ch of "Default model") openedFocus!.handleInput!(ch);
			openedFocus!.handleInput!("\r");
			const defaultModelText = stripAnsi(openedSettings!.render(120).join("\n"));
			expect(defaultModelText.split("\n").filter((line) => line.includes("agy/hydrogen"))).toHaveLength(1);
			expect(defaultModelText).not.toContain("acpx/");

			// Also verify legacy session.scopedModels starting on explicitOnly acpx canonicalizes in showModelsSelector.
			disposeSelector?.();
			context.session.scopedModels = [{ model: legacy }];
			enabledPatterns = undefined;
			proto.showModelsSelector.call(context);
			await vi.waitFor(() => {
				expect(stripAnsi(activeSelector!.render(120).join("\n"))).toContain("Model catalogs refreshed.");
			});
			const reopenedText = stripAnsi(activeSelector!.render(120).join("\n"));
			const reopenedHydrogenRows = reopenedText.split("\n").filter((line) => line.includes("agy/hydrogen"));
			expect(reopenedHydrogenRows).toHaveLength(1);
			expect(reopenedHydrogenRows[0]).toContain("✓ ");
			expect(reopenedText).not.toContain("unavailable");
			refreshSpy.mockRestore();
		} finally {
			disposeSelector?.();
			unregisterSecond?.();
		}
	});

	it("canonicalizes active legacy or mixed scopes in /model completions, footer count, and exact selection without widening scope", async () => {
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					const launch = { cwd: process.cwd(), command: process.execPath, args: [] };
					registerRogerAgent(pi, "agy/hydrogen", launch, "Gemini 4 Hydrogen");
					registerRogerAgent(pi, "agy/out-of-scope", launch, "Out Of Scope");
					// Direct ACP registration matching acp/index.ts (primary ACPx + legacy acp & acpx aliases).
					registerAgent(pi, acpV2, "w7bk", launch, "Direct W7BK");
					for (const legacyProvider of acpV2.legacyProviders ?? []) {
						const legacyName = legacyProvider === "acp" ? "ACP v2" : acpV2.name;
						registerAgent(
							pi,
							{ ...acpV2, provider: legacyProvider, name: legacyName, explicitOnly: true },
							"w7bk",
							launch,
							"Direct W7BK",
						);
					}
				},
			],
		});
		const modelRuntime = harness.session.modelRuntime;
		const { provider } = harness.getModel();
		modelRuntime.unregisterProvider(provider);
		await modelRuntime.refresh({ allowNetwork: false });

		const proto = InteractiveMode.prototype as unknown as {
			createBaseAutocompleteProvider(this: typeof modeContext): AutocompleteProvider;
			getCanonicalScopedModels(this: typeof modeContext): ScopedModel[];
			findExactModelMatch(this: typeof modeContext, searchTerm: string): Promise<Model<Api> | undefined>;
			handleModelCommand(this: typeof modeContext, searchTerm?: string): Promise<void>;
			updateAvailableProviderCount(this: typeof modeContext): void;
		};
		const providerCounts: number[] = [];
		const selectedModels: Array<{ provider: string; id: string }> = [];
		const modeContext = {
			session: {
				modelRuntime,
				scopedModels: [] as ScopedModel[],
				promptTemplates: [],
				extensionRunner: { getRegisteredCommands: () => [] },
				resourceLoader: { getSkills: () => ({ skills: [] }) },
				setModel: async (model: Model<Api>) => {
					selectedModels.push({ provider: model.provider, id: model.id });
				},
			},
			settingsManager: { getEnableSkillCommands: () => false },
			sessionManager: { getCwd: () => process.cwd() },
			footerDataProvider: {
				setAvailableProviderCount: (count: number) => providerCounts.push(count),
			},
			footer: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			showStatus: vi.fn(),
			showError: vi.fn(),
			showWarning: vi.fn(),
			maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(async () => {}),
			showModelSelector: vi.fn(),
			skillCommands: new Map<string, string>(),
			fdPath: undefined,
			getCanonicalScopedModels() {
				return proto.getCanonicalScopedModels.call(this);
			},
			findExactModelMatch(searchTerm: string) {
				return proto.findExactModelMatch.call(this, searchTerm);
			},
		};

		const cases = [
			{
				patterns: ["acpx/agy/hydrogen"],
				expectedCompletion: ["ACPx/agy/hydrogen"],
				acceptTerm: "ACPx/agy/hydrogen",
				bareTerm: "agy/hydrogen",
				legacyTerm: "acpx/agy/hydrogen",
				expectedPrimary: { provider: "ACPx", id: "agy/hydrogen" },
				expectedLegacy: { provider: "acpx", id: "agy/hydrogen" },
			},
			{
				patterns: ["agy/hydrogen", "acpx/agy/hydrogen"],
				expectedCompletion: ["ACPx/agy/hydrogen"],
				acceptTerm: "ACPx/agy/hydrogen",
				bareTerm: "agy/hydrogen",
				legacyTerm: "acpx/agy/hydrogen",
				expectedPrimary: { provider: "ACPx", id: "agy/hydrogen" },
				expectedLegacy: { provider: "acpx", id: "agy/hydrogen" },
			},
			{
				patterns: ["ACPx/agy/hydrogen", "acpx/agy/hydrogen"],
				expectedCompletion: ["ACPx/agy/hydrogen"],
				acceptTerm: "ACPx/agy/hydrogen",
				bareTerm: "agy/hydrogen",
				legacyTerm: "acpx/agy/hydrogen",
				expectedPrimary: { provider: "ACPx", id: "agy/hydrogen" },
				expectedLegacy: { provider: "acpx", id: "agy/hydrogen" },
			},
			{
				patterns: ["acp/w7bk"],
				expectedCompletion: ["ACPx/w7bk"],
				acceptTerm: "ACPx/w7bk",
				bareTerm: "w7bk",
				legacyTerm: "acp/w7bk",
				expectedPrimary: { provider: "ACPx", id: "w7bk" },
				expectedLegacy: { provider: "acp", id: "w7bk" },
			},
		];

		for (const testCase of cases) {
			const { scopedModels, diagnostics } = await resolveModelScopeWithDiagnostics(testCase.patterns, modelRuntime);
			expect(diagnostics).toEqual([]);
			modeContext.session.scopedModels = scopedModels;

			const autocomplete = proto.createBaseAutocompleteProvider.call(modeContext);
			const items =
				(
					await autocomplete.getSuggestions(["/model "], 0, 7, {
						signal: new AbortController().signal,
						force: false,
					})
				)?.items ?? [];
			expect(items.map((item) => item.value)).toEqual(testCase.expectedCompletion);

			providerCounts.length = 0;
			proto.updateAvailableProviderCount.call(modeContext);
			expect(providerCounts).toEqual([1]);

			selectedModels.length = 0;
			modeContext.showModelSelector.mockClear();
			await proto.handleModelCommand.call(modeContext, testCase.acceptTerm);
			await proto.handleModelCommand.call(modeContext, testCase.bareTerm);
			await proto.handleModelCommand.call(modeContext, testCase.legacyTerm);
			expect(selectedModels).toEqual([testCase.expectedPrimary, testCase.expectedPrimary, testCase.expectedLegacy]);
			expect(modeContext.showModelSelector).not.toHaveBeenCalled();

			// Out-of-scope models must never resolve or widen the active scope.
			expect(await proto.findExactModelMatch.call(modeContext, "ACPx/agy/out-of-scope")).toBeUndefined();
			expect(await proto.findExactModelMatch.call(modeContext, "agy/out-of-scope")).toBeUndefined();
		}
	});
});
