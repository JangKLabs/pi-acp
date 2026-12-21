/** Direct Roger targets are independent of Wilco discovery and its expiring offers. */

import { isDeepStrictEqual } from "node:util";
import * as z from "zod/v4";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { registerAgent } from "../acp/index.ts";
import { acpV2 } from "../acp/v2.ts";
import { capabilitiesOf, modelCapabilities, type RogerSettings } from "./discovery.ts";

const text = z
	.string()
	.min(1)
	.max(256)
	.regex(/^[^\p{Cc}\p{Cf}]+$/u);
const row = z
	.object({
		key: z.string(),
		target: z.string().regex(/^[\w.-]+$/),
		harness: text,
		harness_label: text,
		acp_version: z.union([z.literal(1), z.literal(2)]),
		model_id: text,
		agent_default: z.boolean().default(false),
		display_name: text,
		transport: z.enum(["local", "remote"]),
		...modelCapabilities.shape,
	})
	.refine((r) => {
		if (r.agent_default && (r.transport !== "local" || r.model_id !== "default")) return false;
		const id = `${r.target}/${r.model_id}`;
		return r.key === id || r.key === `acpx/${id}`;
	});
const listing = z.object({ version: z.literal(1), models: z.array(row) });

/** Register catalog and discovered models under ACPx (keeping `acpx` explicitOnly for saved/CLI compatibility). */
export function registerRogerAgent(
	pi: ExtensionAPI,
	id: string,
	launch: Parameters<typeof registerAgent>[3],
	name: string,
	label?: string,
): () => void {
	const remove = [registerAgent(pi, acpV2, id, launch, name, label)];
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
): Promise<void> {
	const registered = new Map<
		string,
		{
			name: string;
			label: string;
			local: boolean;
			agentDefault: boolean;
			synthesize: boolean;
			facts: ReturnType<typeof capabilitiesOf>;
			remove: () => void;
		}
	>();
	let stopped = false;

	async function list(signal?: AbortSignal) {
		const args = ["acp", "list", "--json"];
		if (!signal) args.push("--no-probe");
		const result = await pi.exec("roger", args, {
			signal,
			timeout: signal ? 25_000 : 1500,
			maxBuffer: 1024 * 1024,
		});
		if (stopped || signal?.aborted) return;
		// Roger is optional. Older installations may only implement connect/serve.
		if (result.code !== 0) return;
		let models: z.infer<typeof row>[];
		try {
			models = listing.parse(JSON.parse(result.stdout)).models;
		} catch {
			// A bad local catalog should not prevent explicit /discover from loading.
			if (signal) throw new Error("Invalid ACPx catalog response");
			return;
		}
		const live = new Map<string, z.infer<typeof row>>();
		for (const model of models) {
			const id = `${model.target}/${model.model_id}`;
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
			// Roger adapts local v1 in open; remote v1 is forwarded as-is.
			const synthesize = !local && version === 1;
			const label = target === model.harness ? model.harness_label : `${model.harness_label} · ${target}`;
			const current = registered.get(id);
			if (
				current &&
				current.name === name &&
				current.label === label &&
				current.local === local &&
				current.agentDefault === agentDefault &&
				current.synthesize === synthesize &&
				isDeepStrictEqual(current.facts, facts)
			)
				continue;
			current?.remove();
			// The peer can gain a real model called "default" between the probe and live setup.
			const args = agentDefault ? ["acp", "open", "--agent-default", id] : ["acp", "open", id];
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
					piTools: config.piTools?.[target],
					defaultPiTools: config.defaultPiTools,
					piNativePermissions: config.piNativePermissions?.[target],
					sessionOptions: config.sessionOptions?.[target],
					capabilities: facts,
				},
				name,
				label,
			);
			registered.set(id, { name, label, local, agentDefault, synthesize, facts, remove });
		}
	}

	// Pinned and cached rows must be available before Pi resolves --model and saved defaults.
	await list();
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
