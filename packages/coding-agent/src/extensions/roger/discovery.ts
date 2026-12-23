import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as z from "zod/v4";
import { getAgentDir } from "../../config.ts";
import { THINKING_LEVEL_OPTIONS } from "../../core/defaults.ts";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import type { ModelCapabilities } from "../acp/connection.ts";

const address = z.string().regex(/^[a-f0-9]{64}$/);
const group = z.string().regex(/^(?:\*\.)?[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/);
function routeOverrides<T extends z.ZodType>(value: T) {
	return z
		.record(z.string().regex(/^(?:(?:acpx|acp[12])\/)?[\w.-]+$/), value)
		.transform((entries) => {
			const routes: Record<string, z.output<T>> = Object.create(null);
			// Bare > ACPx > ACP2 > ACP1, regardless of file order.
			for (const prefix of ["acp1/", "acp2/", "acpx/", ""]) {
				for (const [route, setting] of Object.entries(entries)) {
					if (prefix ? route.startsWith(prefix) : !route.includes("/"))
						routes[route.slice(prefix.length)] = setting;
				}
			}
			return routes;
		})
		.optional();
}
const sessionOptions = z
	.strictObject({
		config: z
			.strictObject({
				mode: z.string().min(1).optional(),
				thought_level: z.string().min(1).optional(),
				speed: z.union([z.string().min(1), z.boolean()]).optional(),
			})
			.optional(),
		systemPromptAppend: z.string().min(1).optional(),
		additionalDirectories: z.array(z.string().refine(isAbsolute, "Expected an absolute path")).optional(),
		images: z.boolean().optional(),
		thinkingLevels: z
			.array(z.enum(THINKING_LEVEL_OPTIONS))
			.min(1)
			.refine((levels) => new Set(levels).size === levels.length, "Duplicate Pi thinking level")
			.optional(),
	})
	.refine((options) => !options.thinkingLevels || options.config?.thought_level === undefined, {
		path: ["thinkingLevels"],
		message: "thinkingLevels cannot be combined with config.thought_level",
	});
const settings = z.strictObject({
	identity: z.union([z.literal("session"), z.literal("shared"), address]).default("session"),
	nick: z.string().min(1).max(128).default("pi"),
	groups: z
		.strictObject({
			acpx: group.default("*.lfg.acpx"),
			acp2: group.optional(),
			acp1: group.optional(),
		})
		.default({ acpx: "*.lfg.acpx" }),
	autoDiscover: z.boolean().default(false),
	refreshSeconds: z.number().int().min(0).default(30),
	cwd: z.string().refine(isAbsolute).optional(),
	/** Per-target opt-in of named global HTTP MCP entries. */
	mcp: routeOverrides(z.array(z.string())),
	/** Per-target opt-in of named MCP providers exposed over ACP type:acp. */
	mcpOverAcp: routeOverrides(z.array(z.string())),
	/** Exact active Pi tools lent to a target. */
	piTools: routeOverrides(z.array(z.string().min(1))),
	/** Exact guest-native tool names configured for review. */
	piNativePermissions: routeOverrides(z.array(z.string().regex(/^[a-zA-Z][\w.-]{0,127}$/))),
	/** Predeclared guest tool bans for local Roger opens, keyed by target. */
	toolPolicy: routeOverrides(z.strictObject({ deny: z.array(z.string().trim().min(1)) })),
	/** Elicitation handling on local Roger targets: cancel+text (default) or opt-in form/URL forwarding. */
	elicitation: routeOverrides(z.enum(["forward", "text"])),
	/** Explicit session controls by target. */
	sessionOptions: routeOverrides(sessionOptions),
	/** Tools lent to a Roger route that names no piTools of its own. */
	defaultPiTools: z.array(z.string().min(1)).optional(),
});
export type RogerSettings = z.infer<typeof settings>;
export function readSettings(): RogerSettings {
	const path = join(getAgentDir(), "roger.json");
	return settings.parse(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
}

const roster = z.object({
	self: address,
	admitted: z.array(address),
	boards: z.array(
		z.object({
			peer: address,
			board: z.object({
				addresses: z.array(z.object({ address, connected: z.boolean(), nick: z.string().nullish() })),
				peers: z.array(z.object({ peer: address, connected: z.boolean() })),
			}),
		}),
	),
});
const listing = z.object({
	host: address,
	issuer: address,
	offer: z.string().regex(/^[!-~]{1,128}$/),
	opening_sha256: address,
});
const article = z.object({ from: address, group: z.string(), record: z.object({ body: z.string().optional() }) });
const decision = z.object({
	proof: z.object({
		body: z.object({
			status: z.literal("opened"),
			actor: address,
			host: address,
			id: z.string(),
			request_sha256: address,
		}),
		request: z.object({ body: z.object({ group: z.string(), body: z.string().optional() }) }),
	}),
});
/** Optional per-model facts a catalogue or discovery offer may carry; all optional, none trusted for setup. */
export const modelCapabilities = z.object({
	supports_images: z.boolean().optional(),
	input_modalities: z.array(z.string().min(1)).optional(),
	thinking_levels: z.array(z.string().min(1)).optional(),
	speed: z
		.object({
			config_id: z.string().min(1),
			type: z.enum(["boolean", "select"]),
			values: z.array(z.string().min(1)).optional(),
			current: z.union([z.string().min(1), z.boolean()]).optional(),
		})
		.optional(),
	modes: z
		.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().optional() }))
		.optional(),
	context_window: z.number().int().positive().optional(),
});
export type AdvertisedModel = z.infer<typeof modelCapabilities>;
const advertisedModel = z.object({
	id: z.string().regex(/^[\w./:+-]{1,256}$/),
	name: z
		.string()
		.trim()
		.min(1)
		.max(256)
		.regex(/^[^\p{Cc}\p{Cf}]+$/u),
	...modelCapabilities.shape,
});
const advertisement = z.object({
	acp: z.union([z.literal(1), z.literal(2)]),
	peer: address,
	id: address,
	expires_ms: z.number().int(),
	nick: z.string().nullish(),
	models: z.array(advertisedModel).optional(),
});

/** The Pi-facing facts of a catalogue row or offer, with the catalogue's spelling mapped onto Pi's. */
export function capabilitiesOf(model: AdvertisedModel): ModelCapabilities {
	return {
		...(model.supports_images !== undefined && { supportsImages: model.supports_images }),
		...(model.input_modalities !== undefined && { inputModalities: model.input_modalities }),
		...(model.thinking_levels !== undefined && { thinkingLevels: model.thinking_levels }),
		speed: model.speed,
		modes: model.modes,
		...(model.context_window !== undefined && { contextWindow: model.context_window }),
	};
}

function decode(raw?: string): unknown {
	if (!raw) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

export interface Server {
	id: string;
	models?: z.infer<typeof advertisedModel>[];
	peer: string;
	target: string;
	local: boolean;
	version: 1 | 2;
	name: string;
	expires: number;
}

export function readOffer(item: z.infer<typeof article>, raw: unknown, peer: string, version?: 1 | 2) {
	const entry = listing.safeParse(decode(item.record.body)).data;
	const proof = decision.safeParse(raw).data?.proof;
	if (
		!entry ||
		!proof ||
		entry.host !== peer ||
		entry.issuer !== item.from ||
		proof.body.actor !== entry.issuer ||
		proof.body.host !== entry.host ||
		proof.body.id !== entry.offer ||
		proof.body.request_sha256 !== entry.opening_sha256 ||
		proof.request.body.group !== item.group
	)
		return;
	const ad = advertisement.safeParse(decode(proof.request.body.body)).data;
	if (!ad) return { offer: entry.offer };
	if (
		(version !== undefined && ad.acp !== version) ||
		ad.peer !== peer ||
		ad.id !== entry.issuer ||
		ad.expires_ms <= Date.now()
	)
		return;
	return { offer: entry.offer, ad };
}

// Roger locks a mailbox for the lifetime of a command. Serialize calls for this
// identity and keep its keys outside the pool roger acp serve can borrow.
export class Discovery {
	private readonly subscribed = new Set<string>();
	private readonly args: string[] = [];
	private readonly abort = new AbortController();
	private identity?: string;

	private readonly pi: ExtensionAPI;
	private readonly config: RogerSettings;

	constructor(pi: ExtensionAPI, config: RogerSettings, session: string) {
		this.pi = pi;
		this.config = config;
		if (config.identity === "session" || config.identity === "shared") {
			const key = config.identity === "session" ? createHash("sha256").update(session).digest("hex") : "shared";
			this.args.push("--data-dir", join(getAgentDir(), "roger", key));
		} else this.identity = config.identity;
	}

	stop() {
		this.abort.abort();
	}

	private async call(...args: string[]): Promise<unknown> {
		this.abort.signal.throwIfAborted();
		const result = await this.pi.exec("roger", ["--json", ...this.args, ...args], {
			timeout: 5000,
			signal: this.abort.signal,
			maxBuffer: 8 * 1024 * 1024,
		});
		if (result.code !== 0) throw new Error(result.stderr.trim() || "No response from the discovery service");
		return JSON.parse(result.stdout);
	}

	private async client(...args: string[]) {
		if (!this.identity) {
			const saved = z
				.object({ identities: z.array(z.object({ id: address })) })
				.parse(await this.call("identity", "list"));
			this.identity =
				saved.identities[0]?.id ??
				z.object({ id: address }).parse(await this.call("identity", "create", "--nick", this.config.nick)).id;
		}
		return this.call(...args, "--id", this.identity);
	}

	async scan() {
		await this.client("group", "subscriptions");
		const peers = roster.parse(await this.call("peers"));
		const home = peers.boards.find((b) => b.peer === peers.self);
		const live = new Set(
			home?.board.peers.filter((p) => p.connected && peers.admitted.includes(p.peer)).map((p) => p.peer),
		);
		live.add(peers.self);
		const servers = new Map<string, Server>();
		const offers: string[] = [];
		const { acp1, acp2, acpx } = this.config.groups;
		// ACPx accepts either wire version. A separately configured legacy group still pins its version.
		const patterns = new Map<string, 1 | 2 | undefined>([[acpx, undefined]]);
		if (acp2 && !patterns.has(acp2)) patterns.set(acp2, 2);
		if (acp1 && !patterns.has(acp1)) patterns.set(acp1, 1);
		for (const peer of live) {
			const members = peers.boards.find((b) => b.peer === peer)?.board.addresses ?? [];
			const local = peer === peers.self;
			const where = local ? "local" : peer.slice(0, 12);
			for (const [group, expectedVersion] of patterns) {
				const [owner] = group.split(".");
				const qualified = address.safeParse(owner).success;
				if (qualified && owner !== peer) continue;
				const suffix = qualified ? group.slice(65) : group.replace(/^\*\./, "");
				const name = `${peer}.${suffix}`;
				if (!this.subscribed.has(name)) {
					await this.client("group", "subscribe", "--pattern", name);
					this.subscribed.add(name);
				}
				const groups = z
					.object({
						groups: z.array(z.object({ group: z.string(), high_water: z.number() })),
					})
					.parse(await this.client("group", "list", "--peer", peer, "--prefix", suffix));
				const head = groups.groups.find((g) => g.group === name)?.high_water;
				if (!head) continue;
				const page = z
					.object({ articles: z.array(article) })
					.parse(
						await this.client(
							"group",
							"articles",
							"--group",
							name,
							"--after",
							String(Math.max(0, head - 50)),
							"--limit",
							"50",
						),
					);
				for (const item of page.articles.reverse()) {
					const entry = listing.safeParse(decode(item.record.body)).data;
					if (!entry || item.group !== name || entry.host !== peer || entry.issuer !== item.from) continue;
					const raw = await this.client("op-status", "--host", peer, "--from", item.from, "--op-id", entry.offer);
					const found = readOffer(item, raw, peer, expectedVersion);
					if (!found) continue;
					const member = members.find((m) => m.address === item.from);
					const nick = (member?.nick ?? found.ad?.nick ?? "")
						.replace(/[^\w .-]/g, "")
						.trim()
						.slice(0, 48);
					const label = [nick, item.from.slice(0, 12), where].filter(Boolean).join(" · ");
					if (!found.ad) {
						offers.push(`${suffix} · ${label} · ${found.offer}`);
					} else if (member?.connected) {
						const version = found.ad.acp;
						const key = `${version}/${item.from}`;
						if (servers.has(key)) continue;
						servers.set(key, {
							id: `v${version}-${item.from.slice(0, 20)}`,
							peer,
							target: item.from,
							version,
							local,
							name: label,
							expires: found.ad.expires_ms,
							models: found.ad.models,
						});
					}
				}
			}
		}
		return { servers: [...servers.values()], offers };
	}
}
