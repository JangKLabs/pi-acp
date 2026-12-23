/** Direct Roger targets are independent of Wilco discovery and its expiring offers. */

import { isDeepStrictEqual } from "node:util";
import * as z from "zod/v4";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { splitThinkingSuffix } from "../../core/model-resolver.ts";
import type { ModelRuntime } from "../../core/model-runtime.ts";
import { registerAgent } from "../acp/index.ts";
import { acpV2 } from "../acp/v2.ts";
import { capabilitiesOf, modelCapabilities, type RogerSettings } from "./discovery.ts";

const text = z
	.string()
	.min(1)
	.max(256)
	.regex(/^[^\p{Cc}\p{Cf}]+$/u);
const targetId = z.string().regex(/^[\w.-]+$/);
const row = z
	.object({
		key: z.string(),
		target: targetId,
		harness: text,
		harness_label: text,
		acp_version: z.union([z.literal(1), z.literal(2)]),
		model_id: text,
		agent_default: z.boolean().default(false),
		managed_v1_steering: z.boolean().optional(),
		display_name: text,
		transport: z.enum(["local", "remote"]),
		...modelCapabilities.shape,
	})
	.refine((r) => {
		if (r.agent_default && (r.transport !== "local" || r.model_id !== "default")) return false;
		if (r.managed_v1_steering && (r.transport !== "local" || r.agent_default)) return false;
		const id = `${r.target}/${r.model_id}`;
		return r.key === id || r.key === `acpx/${id}`;
	});
const unprobedTarget = z.object({
	target: targetId,
	harness: text,
	harness_label: text,
	acp_version: z.union([z.literal(1), z.literal(2)]),
	managed_v1_steering: z.boolean().optional(),
	allow_models: z.array(text).optional(),
	exclude_models: z.array(text).default([]),
});
const listing = z.object({
	version: z.literal(1),
	models: z.array(row),
	candidate: row.optional(),
	restore_agent_defaults: z.array(targetId).default([]),
	unprobed_targets: z.array(unprobedTarget).default([]),
});

type PhysicalFind = ModelRuntime["getPhysicalModel"];
type PhysicalList = (providerId: string) => readonly ReturnType<ModelRuntime["getPhysicalModels"]>[number][];
type CatalogRuntime = Pick<ModelRuntime, "getPhysicalModel"> &
	Partial<Pick<ModelRuntime, "getPhysicalModels" | "onModelPickerOpen">>;

function alnumTokens(value: string): string[] {
	return value
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

function matchClaudeAlias(find: PhysicalFind, list: PhysicalList | undefined, id: string, displayName?: string) {
	const exact = find("anthropic", id);
	if (exact || id === "default" || !list) return exact;
	const models = list("anthropic");
	const aliasTokens = alnumTokens(id);
	if (!aliasTokens.length) return undefined;
	if (displayName && displayName !== id) {
		const nameTokens = alnumTokens(displayName);
		if (nameTokens.length >= 2 && nameTokens.some((t) => /^\d+$/.test(t))) {
			const matches = models.filter((m) => {
				const mt = alnumTokens(m.id);
				return (
					mt.length > nameTokens.length &&
					aliasTokens.every((t) => mt.includes(t)) &&
					nameTokens.every((t, i) => mt[mt.length - nameTokens.length + i] === t)
				);
			});
			if (matches.length === 1) return matches[0];
		}
	}
	if (aliasTokens.length === 1) {
		const family = aliasTokens[0]!;
		const prefix = `claude-${family}-`;
		const familyModels = models.filter((m) => m.id.startsWith(prefix) && /^claude-[a-z]+-\d+(?:-\d+)?$/.test(m.id));
		familyModels.sort((a, b) => {
			const av = a.id.slice(prefix.length).split("-").map(Number);
			const bv = b.id.slice(prefix.length).split("-").map(Number);
			return (bv[0] ?? 0) - (av[0] ?? 0) || (bv[1] ?? 0) - (av[1] ?? 0);
		});
		return familyModels[0];
	}
	return undefined;
}

/** Match a harness and physical catalog model, accounting for donor alias and variant spellings. */
function catalogModel(
	find: PhysicalFind,
	list: PhysicalList | undefined,
	harness: string,
	id: string,
	displayName?: string,
) {
	switch (harness) {
		case "agy":
		case "antigravity":
			return find("google-ai-ultra", id) ?? find("google", id) ?? find("anthropic", id) ?? find("openai-codex", id);
		case "muse":
			return (
				find("meta", id) ??
				(id.endsWith("-contributor") ? find("meta", id.slice(0, -"-contributor".length)) : undefined)
			);
		case "codex":
			return find("openai-codex", id);
		case "grok":
			return (
				find("xai", id) ??
				find("anthropic", id) ??
				find("openai-codex", id) ??
				find("google-ai-ultra", id) ??
				find("google", id) ??
				find("meta", id) ??
				find("kimi-coding", id)
			);
		case "claude":
			return matchClaudeAlias(find, list, id, displayName);
		case "kimi":
			return (
				find("kimi-coding", id) ??
				(id.startsWith("kimi-code/") ? find("kimi-coding", id.slice("kimi-code/".length)) : undefined)
			);
		case "gemini":
			return find("google", id);
		default:
			return find(harness, id);
	}
}

function harnessModels(list: PhysicalList, harness: string) {
	switch (harness) {
		case "agy":
		case "antigravity":
			return list("google-ai-ultra");
		case "muse":
			return list("meta");
		case "codex":
			return list("openai-codex");
		case "grok":
			return list("xai");
		case "claude":
			return list("anthropic");
		case "kimi":
			return list("kimi-coding");
		case "gemini":
			return list("google");
		default:
			return list(harness);
	}
}

function listsModel(
	target: { allow_models?: readonly string[]; exclude_models: readonly string[] },
	id: string,
): boolean {
	const excluded = target.exclude_models.some((rule) =>
		rule.endsWith("*") ? id.startsWith(rule.slice(0, -1)) : id === rule,
	);
	return !excluded && (!target.allow_models || target.allow_models.includes(id));
}

/** Register catalog and discovered models under ACPx (keeping `acpx` explicitOnly for saved/CLI compatibility). */
export function registerRogerAgent(
	pi: ExtensionAPI,
	id: string,
	launch: Parameters<typeof registerAgent>[3],
	name: string,
	label?: string,
	visibility: "picker" | "restore" = "picker",
): () => void {
	const family = visibility === "restore" ? { ...acpV2, explicitOnly: true } : acpV2;
	const remove = [registerAgent(pi, family, id, launch, name, label)];
	for (const provider of acpV2.legacyProviders ?? []) {
		if (provider === "acpx") {
			remove.push(registerAgent(pi, { ...acpV2, provider, explicitOnly: true }, id, launch, name, label));
		}
	}
	return () => {
		for (const unregister of remove) unregister();
	};
}

/** Adapt a legacy ACP1 stream in Roger before presenting it to Pi's ACP2 client. */
export const synthesizeLegacy = (args: string[]): string[] => ["acp", "agent", "--synthesize", "--", "roger", ...args];

/** Load direct Roger targets now and refresh them on picker open. */
export async function registerCatalog(
	pi: ExtensionAPI,
	config: Pick<
		RogerSettings,
		| "cwd"
		| "mcp"
		| "mcpOverAcp"
		| "piTools"
		| "piNativePermissions"
		| "toolPolicy"
		| "elicitation"
		| "sessionOptions"
		| "defaultPiTools"
	>,
	cliRoute?: string,
	runtime?: CatalogRuntime,
): Promise<void> {
	const registered = new Map<
		string,
		{
			name: string;
			harness: string;
			label: string;
			local: boolean;
			restore: boolean;
			synthesize: boolean;
			managed: boolean;
			facts: ReturnType<typeof capabilitiesOf>;
			remove: () => void;
		}
	>();
	let stopped = false;
	let warnUi: ((message: string, type?: "info" | "warning" | "error") => void) | undefined;
	/** Surface a probe failure where the operator can see it: the session UI, else stderr. */
	function warn(message: string): void {
		if (warnUi) warnUi(message, "warning");
		else console.error(`Warning: ${message}`);
	}

	const findPhysical = runtime ? runtime.getPhysicalModel.bind(runtime) : undefined;
	const listPhysical = runtime?.getPhysicalModels ? runtime.getPhysicalModels.bind(runtime) : undefined;

	async function queryListing(
		args: string[],
		signal?: AbortSignal,
		timeout = 25_000,
	): Promise<z.infer<typeof listing> | undefined> {
		const result = await pi.exec("roger", args, {
			signal,
			timeout,
			maxBuffer: 1024 * 1024,
		});
		if (stopped || signal?.aborted || result.code !== 0) return undefined;
		try {
			return listing.parse(JSON.parse(result.stdout));
		} catch {
			if (signal) throw new Error("Invalid ACPx catalog response");
			return undefined;
		}
	}

	/** The last successful probe of each target: what its donor really lists. */
	const probed = new Map<string, z.infer<typeof listing>>();
	/** Targets being probed or queued for a probe, shared so no target is probed twice at once. */
	const probing = new Map<string, Promise<void>>();
	const waiting: (() => void)[] = [];
	// Roger does not serialize probes, so bound how many donors start at once.
	let slots = 2;

	/** Probe one target and apply the result to that target alone, replacing any filled-in rows. */
	function probe(target: string, restoreDefaults: readonly string[]): Promise<void> {
		let pending = probing.get(target);
		if (pending) return pending;
		pending = (async () => {
			if (slots) slots--;
			else await new Promise<void>((resolve) => waiting.push(resolve));
			try {
				if (stopped) return;
				// No caller signal: a closing picker must not cancel a probe others are waiting on.
				const result = await queryListing(["acp", "list", "--json", "--target", target]);
				if (stopped) return;
				if (!result) {
					warn(
						`ACPx: ${target} could not be probed yet; still listed as available and retried on the next catalog refresh`,
					);
					return;
				}
				probed.set(target, result);
				const restore = new Set([...restoreDefaults, ...result.restore_agent_defaults]);
				applyCatalog({ ...result, restore_agent_defaults: [...restore] }, undefined, target);
			} finally {
				const next = waiting.shift();
				if (next) next();
				else slots++;
			}
		})().finally(() => probing.delete(target));
		probing.set(target, pending);
		return pending;
	}

	function probeUnprobed(catalog: z.infer<typeof listing>): Promise<unknown> {
		return Promise.all(catalog.unprobed_targets.map((t) => probe(t.target, catalog.restore_agent_defaults)));
	}

	/** Show each unprobed target as last probed, else filled in from the physical catalogs until it is. */
	function fillUnprobed(catalog: z.infer<typeof listing>): z.infer<typeof listing> {
		const models = [...catalog.models];
		const restore = new Set(catalog.restore_agent_defaults);
		for (const target of catalog.unprobed_targets) {
			const known = probed.get(target.target);
			if (known) {
				models.push(...known.models.filter((m) => m.target === target.target));
				for (const t of known.restore_agent_defaults) restore.add(t);
				continue;
			}
			if (!listPhysical) continue;
			for (const m of harnessModels(listPhysical, target.harness)) {
				if (!listsModel(target, m.id)) continue;
				models.push({
					key: `${target.target}/${m.id}`,
					target: target.target,
					harness: target.harness,
					harness_label: target.harness_label,
					acp_version: target.acp_version,
					model_id: m.id,
					agent_default: false,
					managed_v1_steering: target.managed_v1_steering,
					display_name: m.name,
					transport: "local",
				});
			}
		}
		return { ...catalog, models, restore_agent_defaults: [...restore] };
	}

	/** Wait for probes on a caller's behalf; its signal ends the wait, not the probes. */
	async function waitFor(probes: Promise<unknown>, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		let stopWaiting = () => {};
		const aborted = new Promise<void>((resolve) => {
			stopWaiting = resolve;
			signal.addEventListener("abort", stopWaiting, { once: true });
		});
		try {
			await Promise.race([probes, aborted]);
		} finally {
			signal.removeEventListener("abort", stopWaiting);
		}
	}

	async function list(signal?: AbortSignal, onlyTarget?: string, candidate?: string): Promise<void> {
		// An explicit route whose target is already being probed waits for that probe.
		const running = onlyTarget && !candidate ? probing.get(onlyTarget) : undefined;
		if (running) return running;
		let catalog: z.infer<typeof listing> | undefined;
		if (signal && !onlyTarget && !candidate && listPhysical) {
			catalog = await queryListing(["acp", "list", "--json", "--no-probe"], signal, 25_000);
			if (stopped || signal.aborted) return;
			if (!catalog) return;
			if (!catalog.models.length && !catalog.unprobed_targets.length) {
				// Older Roger builds omit unprobed_targets; fall back to full listing when cold.
				catalog = await queryListing(["acp", "list", "--json"], signal, 25_000);
				if (stopped || signal.aborted || !catalog) return;
			} else {
				applyCatalog(fillUnprobed(catalog));
				await waitFor(probeUnprobed(catalog), signal);
				return;
			}
		} else {
			const args = ["acp", "list", "--json"];
			if (onlyTarget) {
				args.push("--target", onlyTarget);
				if (candidate) args.push("--candidate", candidate);
			} else if (!signal) args.push("--no-probe");
			const result = await pi.exec("roger", args, {
				signal,
				timeout: signal || onlyTarget ? 25_000 : 1500,
				maxBuffer: 1024 * 1024,
			});
			if (stopped || signal?.aborted) return;
			// Older Roger builds do not know --candidate. Keep their exact targeted lookup.
			if (result.code !== 0) {
				if (candidate) await list(signal, onlyTarget);
				return;
			}
			try {
				catalog = listing.parse(JSON.parse(result.stdout));
			} catch {
				// A bad local catalog should not prevent explicit /discover from loading.
				if (signal) throw new Error("Invalid ACPx catalog response");
				return;
			}
			// Startup renders the fast --no-probe output now; every unprobed target is then
			// checked against its donor in the background.
			if (!signal && !onlyTarget && !candidate) {
				applyCatalog(fillUnprobed(catalog));
				void probeUnprobed(catalog);
				return;
			}
		}
		applyCatalog(catalog, signal, onlyTarget, candidate);
	}

	function applyCatalog(
		catalog: z.infer<typeof listing>,
		signal?: AbortSignal,
		onlyTarget?: string,
		candidate?: string,
	): void {
		const live = new Map<string, z.infer<typeof row>>();
		const restoreTargets = new Set(catalog.restore_agent_defaults);
		for (const model of catalog.models) {
			if (onlyTarget && model.target !== onlyTarget) continue;
			// The reserved prefix cannot be a Roger target. A saved agent choice
			// therefore stays distinct from a subsequent literal model named default.
			const agentId = `@agent/${model.target}`;
			const id = model.agent_default ? agentId : `${model.target}/${model.model_id}`;
			if (model.transport === "local" && restoreTargets.has(model.target) && !live.has(agentId)) {
				live.set(agentId, {
					key: `${model.target}/default`,
					target: model.target,
					harness: model.harness,
					harness_label: model.harness_label,
					transport: "local",
					acp_version: model.acp_version,
					model_id: "default",
					display_name: "Agent default",
					agent_default: true,
				});
			}
			const current = live.get(id);
			if (
				!current ||
				(model.key === id && current.key !== id) ||
				(model.key === current.key && model.acp_version > current.acp_version)
			) {
				live.set(id, model);
			}
		}
		const proposed = catalog.candidate;
		if (
			candidate &&
			proposed &&
			proposed.target === onlyTarget &&
			(proposed.model_id === candidate || targetId.safeParse(proposed.target).success) &&
			proposed.transport === "local" &&
			!proposed.agent_default &&
			!live.size &&
			findPhysical
		) {
			const physical = catalogModel(findPhysical, listPhysical, proposed.harness, candidate, proposed.display_name);
			if (!physical) {
				void list(signal, onlyTarget);
				return;
			}
			live.set(`${onlyTarget}/${candidate}`, {
				...proposed,
				key: `${onlyTarget}/${candidate}`,
				model_id: candidate,
				display_name: physical.name,
			});
		}
		for (const [id, entry] of registered) {
			if (onlyTarget && !id.startsWith(`${onlyTarget}/`) && id !== `@agent/${onlyTarget}`) continue;
			if (!live.has(id)) {
				entry.remove();
				registered.delete(id);
			}
		}
		for (const [id, model] of live) {
			const { target, model_id: modelId, display_name: name, acp_version: version } = model;
			const facts = capabilitiesOf(model);
			const local = model.transport === "local";
			const agentDefault = model.agent_default;
			const restore =
				(agentDefault && restoreTargets.has(target)) || (candidate !== undefined && !catalog.models.length);
			// Roger adapts local v1 in open; remote v1 is forwarded as-is.
			const synthesize = !local && version === 1;
			// Existing tool and review grants take precedence over optional steering.
			const managed =
				!!model.managed_v1_steering &&
				!(config.piTools?.[target] ?? config.defaultPiTools)?.length &&
				!config.mcp?.[target]?.length &&
				!config.mcpOverAcp?.[target]?.length &&
				!config.piNativePermissions?.[target]?.length;
			const label = target === model.harness ? model.harness_label : `${model.harness_label} · ${target}`;
			const current = registered.get(id);
			if (
				current &&
				current.name === name &&
				current.harness === model.harness &&
				current.label === label &&
				current.local === local &&
				current.restore === restore &&
				current.synthesize === synthesize &&
				current.managed === managed &&
				isDeepStrictEqual(current.facts, facts)
			)
				continue;
			current?.remove();
			// The peer can gain a real model called "default" between the probe and live setup.
			const args = agentDefault ? ["acp", "open", "--agent-default", `${target}/default`] : ["acp", "open", id];
			const endpointArgs = ["acp", "open", target];
			const remove = registerRogerAgent(
				pi,
				id,
				{
					command: "roger",
					args: synthesize ? synthesizeLegacy(args) : args,
					endpointArgs: synthesize ? synthesizeLegacy(endpointArgs) : endpointArgs,
					cwd: local ? undefined : config.cwd,
					modelId: agentDefault ? undefined : modelId,
					start: "select",
					mcp: config.mcp?.[target],
					mcpOverAcp: config.mcpOverAcp?.[target],
					managedRoger: managed,
					piTools: managed ? [] : config.piTools?.[target],
					defaultPiTools: config.defaultPiTools,
					piNativePermissions: config.piNativePermissions?.[target],
					toolPolicy: local ? config.toolPolicy?.[target] : undefined,
					elicitation: local ? config.elicitation?.[target] : undefined,
					sessionOptions: config.sessionOptions?.[target],
					capabilities: facts,
					catalogModel: agentDefault
						? undefined
						: (find, listFn) => catalogModel(find, listFn ?? listPhysical, model.harness, modelId, name),
				},
				name,
				label,
				restore ? "restore" : "picker",
			);
			registered.set(id, {
				name,
				harness: model.harness,
				label,
				local,
				restore,
				synthesize,
				managed,
				facts,
				remove,
			});
		}
	}

	// An explicit listing has no session, so no session_start: let it wait for the startup probes.
	const detachSettle = runtime?.onModelPickerOpen?.((signal) => waitFor(Promise.all(probing.values()), signal));
	// Pinned and cached rows must be available before Pi resolves --model and saved defaults.
	await list();
	// Only an explicit, uncached CLI route can probe at startup. Consume its
	// result directly: the catalog cache can be read-only or absent.
	if (cliRoute?.includes("/") && !registered.has(cliRoute)) {
		const base = splitThinkingSuffix(cliRoute)?.base ?? cliRoute;
		const target = base.startsWith("@agent/") ? base.slice(7) : base.split("/", 1)[0];
		if (!registered.has(base) && targetId.safeParse(target).success) {
			// Without an inventory, a colon suffix could still be part of a literal ID.
			const id = base.slice(target.length + 1);
			const known =
				findPhysical &&
				base === cliRoute &&
				!base.startsWith("@agent/") &&
				catalogModel(findPhysical, listPhysical, target, id);
			await list(undefined, target, known ? id : undefined);
		}
	}
	let unsubscribe: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		unsubscribe?.();
		warnUi = (message, type) => ctx.ui.notify(message, type);
		unsubscribe = ctx.modelRegistry.onModelPickerOpen(list);
	});
	pi.on("session_shutdown", () => {
		stopped = true;
		unsubscribe?.();
		detachSettle?.();
		for (const entry of registered.values()) entry.remove();
		registered.clear();
	});
}
