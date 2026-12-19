import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { type LegacyAlias, registerCatalog, registerRogerAgent, synthesizeLegacy } from "./catalog.ts";
import { capabilitiesOf, Discovery, readSettings, type Server } from "./discovery.ts";

/** Keep short IDs with their first listener, even after the listener disappears. */
export function catalog(servers: Server[], owners: Map<string, string>) {
	const live = new Map<
		string,
		{
			server: Server;
			id: string;
			aliases: LegacyAlias[];
			name: string;
			modelId?: string;
			capabilities?: ReturnType<typeof capabilitiesOf>;
		}
	>();
	for (const server of servers) {
		if (!server.models?.length) {
			const { id, name } = server;
			live.set(`acpx/${id}`, { server, id, name, aliases: [{ provider: "roger", id }] });
			continue;
		}
		const provider = `ACP${server.version}` as const;
		for (const model of server.models) {
			const shortKey = `acpx/${model.id}`;
			if (!owners.has(shortKey)) owners.set(shortKey, server.target);
			const id =
				model.id.includes("/") || owners.get(shortKey) !== server.target
					? `${server.target}/${model.id}`
					: model.id;
			const key = `acpx/${id}`;
			const prior = live.get(key);
			const aliases: LegacyAlias[] = prior?.aliases ?? [{ provider: "roger", id }];
			// Saved discovery IDs used a separate short-ID owner per wire version.
			const legacyKey = `${provider}/${model.id}`;
			if (!owners.has(legacyKey)) owners.set(legacyKey, server.target);
			const suffix = server.target.slice(0, 12);
			const legacyId = model.id.includes("/")
				? `@${suffix}/${model.id}`
				: owners.get(legacyKey) === server.target
					? model.id
					: `${model.id}@${suffix}`;
			if (!aliases.some((alias) => alias.provider === provider && alias.id === legacyId)) {
				aliases.push({ provider, id: legacyId });
			}
			if (prior && prior.server.version >= server.version) continue;
			live.set(key, {
				server,
				aliases,
				id,
				name: model.name,
				modelId: model.id,
				capabilities: capabilitiesOf(model),
			});
		}
	}
	return live;
}

export default async function roger(pi: ExtensionAPI) {
	const config = readSettings();
	await registerCatalog(pi, config);
	let discovery: Discovery | undefined;
	let session: string | undefined;
	let pending: Promise<void> | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	const owners = new Map<string, string>();
	const models = new Map<
		string,
		{
			expires: number;
			name: string;
			peer: string;
			target: string;
			local: boolean;
			version: Server["version"];
			aliases: LegacyAlias[];
			capabilities?: ReturnType<typeof capabilitiesOf>;
			remove: () => void;
		}
	>();

	function stop() {
		clearInterval(timer);
		discovery?.stop();
		discovery = undefined;
		session = undefined;
		pending = undefined;
		for (const model of models.values()) model.remove();
		models.clear();
		owners.clear();
	}

	async function scan(ctx: ExtensionContext, notify: boolean) {
		const id = ctx.sessionManager.getSessionId();
		if (!discovery || id !== session) {
			stop();
			discovery = new Discovery(pi, config, id);
			session = id;
			if (config.refreshSeconds) {
				timer = setInterval(() => {
					if (ctx.isIdle()) void scan(ctx, false);
				}, config.refreshSeconds * 1000);
				timer.unref();
			}
		}

		const current = discovery;
		const run = async () => {
			try {
				const { servers, offers } = await current.scan();
				if (discovery !== current) return;
				const live = catalog(servers, owners);
				for (const [id, model] of models) {
					const next = live.get(id);
					if (
						!next ||
						next.name !== model.name ||
						next.server.peer !== model.peer ||
						next.server.target !== model.target ||
						next.server.local !== model.local ||
						next.server.version !== model.version ||
						!isDeepStrictEqual(next.aliases, model.aliases) ||
						!isDeepStrictEqual(next.capabilities, model.capabilities)
					) {
						model.remove();
						models.delete(id);
					}
				}
				for (const [key, { server, aliases, id, name, modelId, capabilities }] of live) {
					const existing = models.get(key);
					if (existing) {
						existing.expires = server.expires;
						continue;
					}
					const { target } = server;
					const args = ["acp", "connect", "--peer", `${server.local ? "local" : server.peer}/${target}`];
					const remove = registerRogerAgent(
						pi,
						id,
						{
							command: "roger",
							args: server.version === 1 ? synthesizeLegacy(args) : args,
							cwd: config.cwd ?? ctx.cwd,
							modelId,
							capabilities,
							mcp: config.mcp?.[target],
							mcpOverAcp: config.mcpOverAcp?.[target],
							piTools: config.piTools?.[target],
							defaultPiTools: config.defaultPiTools,
							piNativePermissions: config.piNativePermissions?.[target],
							sessionOptions: config.sessionOptions?.[target],
						},
						name,
						aliases,
					);
					models.set(key, {
						expires: server.expires,
						name,
						remove,
						peer: server.peer,
						target,
						local: server.local,
						version: server.version,
						aliases,
						capabilities,
					});
				}
				if (notify) {
					ctx.ui.notify(
						[`${live.size} Roger ACPx model(s) in /model`, ...live.keys(), ...offers].join("\n"),
						"info",
					);
				}
			} catch (error) {
				if (discovery !== current) return;
				for (const [id, model] of models) {
					if (model.expires <= Date.now()) {
						model.remove();
						models.delete(id);
					}
				}
				if (notify)
					ctx.ui.notify(`Roger discovery: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		};
		if (pending) await pending;
		if (discovery !== current) return;
		if (!pending) {
			pending = run().finally(() => {
				if (discovery === current) pending = undefined;
			});
		}
		await pending;
	}

	pi.registerCommand("discover", {
		description: "Find Roger ACP agents and offers",
		handler: async (_args, ctx) => scan(ctx, true),
	});
	pi.on("session_start", async (_event, ctx) => {
		// Do not delay startup: Roger may be slow or not running at all.
		if (config.autoDiscover) void scan(ctx, false);
	});
	pi.on("session_shutdown", stop);
}
