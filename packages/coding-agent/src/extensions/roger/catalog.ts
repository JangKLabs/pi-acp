/** Direct Roger targets are independent of Wilco discovery and its expiring offers. */

import { isDeepStrictEqual } from "node:util";
import * as z from "zod/v4";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { registerAgent } from "../acp/index.ts";
import { acpV1 } from "../acp/v1.ts";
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
	.refine((r) => r.key === `acp${r.acp_version}/${r.target}/${r.model_id}`);
const listing = z.object({ version: z.literal(1), models: z.array(row) });

export async function registerCatalog(
	pi: ExtensionAPI,
	config: Pick<
		RogerSettings,
		"cwd" | "mcp" | "mcpOverAcp" | "piTools" | "piNativePermissions" | "sessionOptions" | "defaultPiTools"
	>,
): Promise<void> {
	const registered = new Map<
		string,
		{ name: string; label: string; local: boolean; facts: ReturnType<typeof capabilitiesOf>; remove: () => void }
	>();

	async function list(signal?: AbortSignal) {
		const args = ["acp", "list", "--json"];
		if (!signal) args.push("--no-probe");
		const result = await pi.exec("roger", args, {
			signal,
			timeout: signal ? 25_000 : 1500,
			maxBuffer: 1024 * 1024,
		});
		if (signal?.aborted) return;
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
		const live = new Set(models.map((model) => model.key));
		for (const [key, entry] of registered) {
			if (!live.has(key)) {
				entry.remove();
				registered.delete(key);
			}
		}
		for (const model of models) {
			const { key, target, model_id: modelId, display_name: name, acp_version: version } = model;
			const facts = capabilitiesOf(model);
			const local = model.transport === "local";
			// Remote ACP2 routes honor the same explicit opt-ins as local ones; the loan and review
			// code decides per connection what the peer and UI support.
			const isV2 = version === 2;
			const route = `acp${version}/${target}`;
			const label = model.target === model.harness ? model.harness_label : `${model.harness_label} · ${target}`;
			const current = registered.get(key);
			if (
				current &&
				current.name === name &&
				current.label === label &&
				current.local === local &&
				isDeepStrictEqual(current.facts, facts)
			)
				continue;
			current?.remove();
			const family = version === 1 ? acpV1 : acpV2;
			const remove = registerAgent(
				pi,
				{ ...family, provider: `ACP${version}` },
				`${target}/${modelId}`,
				{
					command: "roger",
					args: ["acp", "open", key],
					endpointArgs: ["acp", "open", `acp${version}/${target}`],
					cwd: local ? undefined : config.cwd,
					modelId,
					start: "select",
					mcp: config.mcp?.[route],
					mcpOverAcp: config.mcpOverAcp?.[route],
					piTools: isV2 ? config.piTools?.[route] : undefined,
					defaultPiTools: isV2 ? config.defaultPiTools : undefined,
					piNativePermissions: isV2 ? config.piNativePermissions?.[route] : undefined,
					sessionOptions: isV2 ? config.sessionOptions?.[route] : undefined,
					capabilities: facts,
				},
				name,
				label,
			);
			registered.set(key, { name, label, local, facts, remove });
		}
	}

	// Pinned and cached rows must be available before Pi resolves --model and saved defaults.
	await list();
	let unsubscribe: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		unsubscribe?.();
		unsubscribe = ctx.modelRegistry.onModelPickerOpen(list);
	});
	pi.on("session_shutdown", () => unsubscribe?.());
}
