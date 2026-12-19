import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { registerAgent } from "../acp/index.ts";
import { acpV1 } from "../acp/v1.ts";
import { acpV2 } from "../acp/v2.ts";
import { registerCatalog } from "./catalog.ts";
import { capabilitiesOf, Discovery, readSettings, type Server } from "./discovery.ts";

// Keep the short ID with its first listener for the session. Losing a server
// must not redirect the next prompt to a different peer offering the same model.
export function catalog(servers: Server[], owners: Map<string, string>) {
	const live = new Map<
		string,
		{
			server: Server;
			provider: string;
			id: string;
			name: string;
			modelId?: string;
			capabilities?: ReturnType<typeof capabilitiesOf>;
		}
	>();
	for (const server of servers) {
		if (!server.models?.length) {
			const { id, name } = server;
			live.set(`roger/${id}`, { server, provider: "roger", id, name });
			continue;
		}
		const provider = `ACP${server.version}`;
		for (const model of server.models) {
			const key = `${provider}/${model.id}`;
			if (!owners.has(key)) owners.set(key, server.target);
			// Reserve target/model paths for direct launches even when /discover runs first.
			let id = model.id;
			if (id.includes("/")) id = `@${server.target.slice(0, 12)}/${id}`;
			else if (owners.get(key) !== server.target) id += `@${server.target.slice(0, 12)}`;
			live.set(`${provider}/${id}`, {
				server,
				provider,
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
			target: string;
			local: boolean;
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
						next.server.target !== model.target ||
						next.server.local !== model.local ||
						!isDeepStrictEqual(next.capabilities, model.capabilities)
					) {
						model.remove();
						models.delete(id);
					}
				}
				for (const [key, { server, provider, id, name, modelId, capabilities }] of live) {
					const existing = models.get(key);
					if (existing) {
						existing.expires = server.expires;
						continue;
					}
					const family = server.version === 1 ? acpV1 : acpV2;
					const args = server.local ? ["acp", "connect", "--local"] : ["acp", "connect", "--peer", server.peer];
					args.push("--target", server.target);
					const route = `acp${server.version}/${server.target}`;
					const remove = registerAgent(
						pi,
						{ ...family, provider },
						id,
						{
							command: "roger",
							args,
							cwd: config.cwd ?? ctx.cwd,
							modelId,
							capabilities,
							...(server.version === 2 && {
								piTools: config.piTools?.[route],
								defaultPiTools: config.defaultPiTools,
								sessionOptions: config.sessionOptions?.[route],
							}),
						},
						name,
					);
					models.set(key, {
						expires: server.expires,
						name,
						remove,
						target: server.target,
						local: server.local,
						capabilities,
					});
				}
				if (notify) {
					ctx.ui.notify(
						[`${live.size} Roger ACP model(s) in /model`, ...live.keys(), ...offers].join("\n"),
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
