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
const listing = z.object({
	version: z.literal(1),
	models: z.array(row),
	candidate: row.optional(),
	restore_agent_defaults: z.array(targetId).default([]),
});

/** Match a harness and an exact model ID, not a display name or a nearby provider's alias. */
function catalogModel(find: ModelRuntime["getPhysicalModel"], harness: string, id: string) {
	switch (harness) {
		case "agy":
		case "antigravity":
			return find("google-ai-ultra", id) ?? find("google", id) ?? find("anthropic", id);
		case "muse":
			return find("meta", id);
		case "codex":
			return find("openai-codex", id);
		case "grok":
			return find("xai", id);
		case "claude":
			return find("anthropic", id);
		case "kimi":
			return find("kimi-coding", id);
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
		"cwd" | "mcp" | "mcpOverAcp" | "piTools" | "piNativePermissions" | "sessionOptions" | "defaultPiTools"
	>,
	cliRoute?: string,
	runtime?: Pick<ModelRuntime, "getPhysicalModel">,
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

	async function list(signal?: AbortSignal, onlyTarget?: string, candidate?: string): Promise<void> {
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
		let catalog: z.infer<typeof listing>;
		try {
			catalog = listing.parse(JSON.parse(result.stdout));
		} catch {
			// A bad local catalog should not prevent explicit /discover from loading.
			if (signal) throw new Error("Invalid ACPx catalog response");
			return;
		}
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
			proposed.model_id === candidate &&
			proposed.transport === "local" &&
			!proposed.agent_default &&
			!live.size &&
			runtime
		) {
			const physical = catalogModel(runtime.getPhysicalModel.bind(runtime), proposed.harness, candidate);
			if (!physical) return list(signal, onlyTarget);
			live.set(`${onlyTarget}/${candidate}`, { ...proposed, display_name: physical.name });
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
					sessionOptions: config.sessionOptions?.[target],
					capabilities: facts,
					catalogModel: agentDefault ? undefined : (find) => catalogModel(find, model.harness, modelId),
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
				runtime &&
				base === cliRoute &&
				!base.startsWith("@agent/") &&
				catalogModel(runtime.getPhysicalModel.bind(runtime), target, id);
			await list(undefined, target, known ? id : undefined);
		}
	}
	let unsubscribe: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		unsubscribe?.();
		unsubscribe = ctx.modelRegistry.onModelPickerOpen(list);
	});
	pi.on("session_shutdown", () => {
		stopped = true;
		unsubscribe?.();
		for (const entry of registered.values()) entry.remove();
		registered.clear();
	});
}
