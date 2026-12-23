/** Direct Roger targets are independent of Wilco discovery and its expiring offers. */

import { spawn } from "node:child_process";
import { basename } from "node:path";
import { createInterface } from "node:readline";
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
const listing = z.object({
	version: z.literal(1),
	models: z.array(row),
	candidate: row.optional(),
	restore_agent_defaults: z.array(targetId).default([]),
	unprobed_targets: z.array(z.object({ target: targetId, harness_label: text })).default([]),
});
const authMethod = z.object({
	name: text.catch("Sign in"),
	_meta: z
		.object({ "terminal-auth": z.object({ command: text, args: z.array(text).default([]) }) })
		.optional()
		.catch(undefined),
});
/** Lines of `roger acp list --stream`: what Roger knows, then each target it had to ask. */
const listEvent = z.discriminatedUnion("event", [
	listing.extend({ event: z.literal("listing") }),
	z.object({
		event: z.literal("target"),
		target: targetId,
		status: z.enum(["ready", "auth_required", "failed"]),
		models: z.array(row),
		restore_agent_defaults: z.array(targetId).default([]),
		auth_methods: z.array(authMethod).default([]),
		reason: z.string().default("no reason given"),
	}),
]);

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
			target: string;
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

	/** Targets the running listing still waits for. */
	const checking = new Map<string, { label: string; answered: PromiseWithResolvers<void> }>();
	const signedOut = new Map<string, string>();
	const watchers = new Set<(status: string) => void>();
	let running: { known: Promise<void>; done: Promise<void> } | undefined;

	function status(): string {
		// Two targets can run the same agent.
		const labels = new Set(Array.from(checking.values(), ({ label }) => label));
		return [...(labels.size ? [`Checking ${[...labels].join(", ")}…`] : []), ...signedOut.values()].join(" · ");
	}

	function receive(line: string): void {
		const event = listEvent.parse(JSON.parse(line));
		if (event.event === "listing") {
			for (const { target, harness_label: label } of event.unprobed_targets)
				checking.set(target, { label, answered: Promise.withResolvers<void>() });
			// Rows of a target being asked again stay until it answers.
			applyCatalog(event.models, event.restore_agent_defaults, (target) => !checking.has(target));
		} else {
			const { target, auth_methods: methods } = event;
			const label = checking.get(target)?.label ?? target;
			signedOut.delete(target);
			if (event.status === "auth_required") {
				const login = methods.map(({ name, _meta }) => {
					const terminal = _meta?.["terminal-auth"];
					return terminal ? `run "${[basename(terminal.command), ...terminal.args].join(" ")}"` : name;
				});
				signedOut.set(target, `${label} is signed out: ${login.join(" or ")}`);
			}
			if (event.status === "failed") warn(`ACPx: ${label} could not be checked: ${event.reason}`);
			else applyCatalog(event.models, event.restore_agent_defaults, (t) => t === target);
			checking.get(target)?.answered.resolve();
			checking.delete(target);
		}
		for (const changed of watchers) changed(status());
	}

	/** Start Roger's listing, or join the running one. Nobody who stops waiting stops the listing. */
	function refresh() {
		if (running) return running;
		const known = Promise.withResolvers<void>();
		const child = spawn("roger", ["acp", "list", "--stream"], { stdio: ["ignore", "pipe", "ignore"] });
		// Without Roger there is nothing to list.
		child.on("error", () => {});
		const read = async () => {
			try {
				for await (const line of createInterface({ input: child.stdout })) {
					if (stopped) return;
					receive(line);
					known.resolve();
					// Everyone answered: a picker opened from here on wants a new listing.
					if (!checking.size) return;
				}
				if (child.pid && !stopped) warn("ACPx: Roger stopped before it finished listing agents");
			} catch {
				throw new Error("Invalid ACPx catalog response");
			} finally {
				running = undefined;
				for (const { answered } of checking.values()) answered.resolve();
				checking.clear();
				known.resolve();
			}
		};
		running = { known: known.promise, done: read() };
		running.done.catch(() => {});
		return running;
	}

	/** Wait on a caller's behalf; its signal ends the wait, not the listing. */
	async function waitFor(done: Promise<void> | undefined, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		const aborted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await Promise.race([done, aborted.promise]);
	}

	/** Resolve one route the listing does not have, without waiting for other targets. */
	async function lookup(target: string, candidate?: string): Promise<void> {
		const asked = checking.get(target);
		if (asked && !candidate) return asked.answered.promise;
		const args = ["acp", "list", "--json", "--target", target, ...(candidate ? ["--candidate", candidate] : [])];
		const result = await pi.exec("roger", args, { timeout: 25_000, maxBuffer: 1024 * 1024 });
		if (stopped || result.code !== 0) return;
		let catalog: z.infer<typeof listing>;
		try {
			catalog = listing.parse(JSON.parse(result.stdout));
		} catch {
			return;
		}
		const { models, candidate: proposed } = catalog;
		if (!candidate || models.length || !proposed || proposed.target !== target || !findPhysical) {
			applyCatalog(models, catalog.restore_agent_defaults, (t) => t === target);
			return;
		}
		const physical = catalogModel(findPhysical, listPhysical, proposed.harness, candidate, proposed.display_name);
		if (!physical) return lookup(target);
		const row = { ...proposed, key: `${target}/${candidate}`, model_id: candidate, display_name: physical.name };
		applyCatalog([row], [], (t) => t === target, true);
	}

	/** Replace the rows of every target `owns` accepts. Unlisted rows resolve but stay out of the picker. */
	function applyCatalog(
		models: z.infer<typeof row>[],
		restoreDefaults: readonly string[],
		owns: (target: string) => boolean,
		unlisted = false,
	): void {
		const live = new Map<string, z.infer<typeof row>>();
		const restoreTargets = new Set(restoreDefaults);
		for (const model of models) {
			if (!owns(model.target)) continue;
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
		for (const [id, entry] of registered) {
			if (!live.has(id) && owns(entry.target)) {
				entry.remove();
				registered.delete(id);
			}
		}
		for (const [id, model] of live) {
			const { target, model_id: modelId, display_name: name, acp_version: version } = model;
			const facts = capabilitiesOf(model);
			const local = model.transport === "local";
			const agentDefault = model.agent_default;
			const restore = unlisted || (agentDefault && restoreTargets.has(target));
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
				target,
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
	const detachSettle = runtime?.onModelPickerOpen?.(async (signal, changed) => {
		await waitFor(running?.done, signal);
		changed(status());
	});
	// Pinned and cached rows must be available before Pi resolves --model and saved defaults.
	await waitFor(refresh().known, AbortSignal.timeout(1500));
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
			await lookup(target, known ? id : undefined);
		}
	}
	let unsubscribe: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		unsubscribe?.();
		warnUi = (message, type) => ctx.ui.notify(message, type);
		unsubscribe = ctx.modelRegistry.onModelPickerOpen(async (signal, changed) => {
			watchers.add(changed);
			const { done } = refresh();
			changed(status());
			try {
				await waitFor(done, signal);
			} finally {
				watchers.delete(changed);
			}
		});
	});
	pi.on("session_shutdown", () => {
		stopped = true;
		unsubscribe?.();
		detachSettle?.();
		for (const entry of registered.values()) entry.remove();
		registered.clear();
	});
}
