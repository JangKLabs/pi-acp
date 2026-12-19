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
		display_name: text,
		transport: z.enum(["local", "remote"]),
		...modelCapabilities.shape,
	})
	.refine((r) => {
		const id = `${r.target}/${r.model_id}`;
		return r.key === id || r.key === `acpx/${id}` || r.key === `acp${r.acp_version}/${id}`;
	});
const listing = z.object({ version: z.literal(1), models: z.array(row) });

export type LegacyAlias = { provider: "roger" | "ACP1" | "ACP2"; id: string };

/** Register one visible model and its explicit legacy names with the same normalized launch. */
export function registerRogerAgent(
	pi: ExtensionAPI,
	id: string,
	launch: Parameters<typeof registerAgent>[3],
	name: string,
	aliases: LegacyAlias[],
	label?: string,
): () => void {
	const remove = [registerAgent(pi, acpV2, id, launch, name, label)];
	const legacy = { ...acpV2, name: "ACP v2", explicitOnly: true };
	remove.push(registerAgent(pi, { ...legacy, provider: "roger" }, id, launch, name, label));
	for (const alias of aliases) {
		if (alias.provider === "roger" && alias.id === id) continue;
		remove.push(registerAgent(pi, { ...legacy, provider: alias.provider }, alias.id, launch, name, label));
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
			route: string;
			local: boolean;
			legacyRemote: boolean;
			legacyV1: boolean;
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
			if (signal) throw new Error("Invalid roger acp list --json response");
			return;
		}
		const live = new Map<string, z.infer<typeof row>>();
		const legacyV1s = new Set<string>();
		for (const model of models) {
			const id = `${model.target}/${model.model_id}`;
			const current = live.get(id);
			if (model.acp_version === 1) legacyV1s.add(id);
			if (!current || model.acp_version > current.acp_version) live.set(id, model);
		}
		for (const [id, entry] of registered) {
			if (!live.has(id)) {
				entry.remove();
				registered.delete(id);
			}
		}
		for (const [id, model] of live) {
			const { key, target, model_id: modelId, display_name: name, acp_version: version } = model;
			const facts = capabilitiesOf(model);
			const local = model.transport === "local";
			const legacyV1 = legacyV1s.has(id);
			// Wave 3 open synthesizes local v1 via acp2/. For a legacy remote v1
			// entry its open path is a passthrough, so adapt that stream here.
			const normalized = key === id || key === `acpx/${id}`;
			const legacyRemote = !normalized && version === 1 && !local;
			const route = normalized ? target : `acp${legacyRemote ? 1 : 2}/${target}`;
			const label = target === model.harness ? model.harness_label : `${model.harness_label} · ${target}`;
			const current = registered.get(id);
			if (
				current &&
				current.name === name &&
				current.label === label &&
				current.local === local &&
				current.route === route &&
				current.legacyRemote === legacyRemote &&
				current.legacyV1 === legacyV1 &&
				isDeepStrictEqual(current.facts, facts)
			)
				continue;
			current?.remove();
			const args = ["acp", "open", `${route}/${modelId}`];
			const endpointArgs = ["acp", "open", route];
			const aliases: LegacyAlias[] = [{ provider: "ACP2", id }];
			if (legacyV1) aliases.push({ provider: "ACP1", id });
			const remove = registerRogerAgent(
				pi,
				id,
				{
					command: "roger",
					args: legacyRemote ? synthesizeLegacy(args) : args,
					endpointArgs: legacyRemote ? synthesizeLegacy(endpointArgs) : endpointArgs,
					cwd: local ? undefined : config.cwd,
					modelId,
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
				aliases,
				label,
			);
			registered.set(id, { name, label, route, local, legacyRemote, legacyV1, facts, remove });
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
