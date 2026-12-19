import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { Discovery, readOffer, readSettings, type Server } from "../src/extensions/roger/discovery.ts";
import { catalog } from "../src/extensions/roger/index.ts";

const host = "a".repeat(64);
const issuer = "b".repeat(64);
const digest = "c".repeat(64);
const group = `${host}.lfg.acp1`;
const article = {
	from: issuer,
	group,
	record: { body: JSON.stringify({ host, issuer, offer: "test", opening_sha256: digest }) },
};
function result(payload: object, status = "opened", hash = digest) {
	return {
		proof: {
			body: { host, actor: issuer, id: "test", request_sha256: hash, status },
			request: { body: { group, body: JSON.stringify(payload) } },
		},
	};
}
const ad = { acp: 1, peer: host, id: issuer, nick: "agy", expires_ms: Date.now() + 60_000 };

describe("Roger discovery offers", () => {
	it("reads matching, open ACP advertisements without claiming them", () => {
		expect(readOffer(article, result(ad), host, 1)).toEqual({ offer: "test", ad });
		expect(readOffer(article, result({ work: "fix it" }), host, 1)).toEqual({ offer: "test" });
	});
	it("keeps model names and IDs from the signed advertisement", () => {
		const models = [{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }];
		expect(readOffer(article, result({ ...ad, models }), host, 1)?.ad).toEqual({ ...ad, models });
	});

	it("keeps identical models on different listeners selectable and prefers ACP2 on one listener", () => {
		const server: Server = {
			id: "v1-test",
			name: "server",
			peer: host,
			target: issuer,
			local: false,
			version: 1,
			expires: ad.expires_ms,
			models: [{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
		};
		const other = { ...server, target: digest };
		const owners = new Map<string, string>();
		const live = catalog([server, other, { ...server, version: 2 }], owners);
		const key = "acpx/gemini-4-hydrogen";
		expect(live.size).toBe(2);
		expect(live.get(key)).toMatchObject({
			name: "Gemini 4 Hydrogen",
			server: { target: issuer, version: 2 },
			aliases: [
				{ provider: "roger", id: "gemini-4-hydrogen" },
				{ provider: "ACP1", id: "gemini-4-hydrogen" },
				{ provider: "ACP2", id: "gemini-4-hydrogen" },
			],
		});
		expect(live.get(`acpx/${digest}/gemini-4-hydrogen`)).toMatchObject({
			modelId: "gemini-4-hydrogen",
			server: other,
			aliases: [
				{ provider: "roger", id: `${digest}/gemini-4-hydrogen` },
				{ provider: "ACP1", id: `gemini-4-hydrogen@${digest.slice(0, 12)}` },
			],
		});
		expect(catalog([other], owners).has(key)).toBe(false);
	});

	it("keeps advertised paths out of the direct target namespace", () => {
		const server: Server = {
			id: "listener",
			name: "remote",
			peer: host,
			target: issuer,
			local: false,
			version: 1,
			expires: ad.expires_ms,
			models: [{ id: "agy/hydrogen", name: "Hydrogen" }],
		};
		const live = catalog([server], new Map());
		expect(live.has("acpx/agy/hydrogen")).toBe(false);
		expect(live.get(`acpx/${issuer}/agy/hydrogen`)).toMatchObject({
			server,
			modelId: "agy/hydrogen",
			aliases: [
				{ provider: "roger", id: `${issuer}/agy/hydrogen` },
				{ provider: "ACP1", id: `@${issuer.slice(0, 12)}/agy/hydrogen` },
			],
		});
	});

	it("normalizes per-target options with bare > acpx > acp2 > acp1 precedence", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-roger-settings-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
		try {
			const routeOverrides = {
				agy: ["read"],
				"acp1/agy": ["write"],
				"acp2/agy": ["edit"],
				"acpx/agy": ["bash"],
				"acpx/claude": [],
				"acp2/claude": ["edit"],
				"acp1/claude": ["write"],
				"acp2/codex": ["read"],
				"acp1/codex": ["write"],
				"acp1/muse": ["edit"],
			};
			writeFileSync(
				join(dir, "roger.json"),
				JSON.stringify({
					groups: { acp1: "*.legacy.acp1", acp2: "*.legacy.acp2" },
					mcp: routeOverrides,
					mcpOverAcp: routeOverrides,
					piTools: routeOverrides,
					piNativePermissions: routeOverrides,
					sessionOptions: {
						"acp1/codex": { images: true },
						"acp1/claude": { images: true },
						"acp2/claude": { images: true },
						"acpx/claude": { images: false },
					},
				}),
			);
			const opts = { agy: ["read"], claude: [], codex: ["read"], muse: ["edit"] };
			const { groups, mcp, mcpOverAcp, piTools, piNativePermissions, sessionOptions } = readSettings();
			expect(groups).toEqual({ acpx: "*.lfg.acpx", acp1: "*.legacy.acp1", acp2: "*.legacy.acp2" });
			expect({ mcp, mcpOverAcp, piTools, piNativePermissions, sessionOptions }).toEqual({
				mcp: opts,
				mcpOverAcp: opts,
				piTools: opts,
				piNativePermissions: opts,
				sessionOptions: { codex: { images: true }, claude: { images: false } },
			});
		} finally {
			vi.unstubAllEnvs();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(["*.lfg.acp2", "*.lfg.acpx"])("scans ACPx and %s without registering the listener twice", async (acp2) => {
		const prefixes: string[] = [];
		const exec: ExtensionAPI["exec"] = async (_command, args) => {
			const option = (flag: string) => args[args.indexOf(flag) + 1];
			let payload: unknown;
			if (args.includes("peers")) {
				payload = {
					self: host,
					admitted: [],
					boards: [{ peer: host, board: { peers: [], addresses: [{ address: issuer, connected: true }] } }],
				};
			} else if (args.includes("articles")) {
				const name = option("--group");
				payload = {
					articles: [
						{
							...article,
							group: name,
							record: { body: JSON.stringify({ host, issuer, offer: name, opening_sha256: digest }) },
						},
					],
				};
			} else if (args.includes("op-status")) {
				const name = option("--op-id");
				const model = { id: "hydrogen", name: name.endsWith(".acpx") ? "ACPx Hydrogen" : "Legacy Hydrogen" };
				const { proof } = result({ ...ad, acp: 2, models: [model] });
				payload = {
					proof: { body: { ...proof.body, id: name }, request: { body: { ...proof.request.body, group: name } } },
				};
			} else if (args.includes("--prefix")) {
				const prefix = option("--prefix");
				prefixes.push(prefix);
				payload = { groups: prefix === "lfg.acp1" ? [] : [{ group: `${host}.${prefix}`, high_water: 1 }] };
			} else {
				payload = {};
			}
			return { stdout: JSON.stringify(payload), stderr: "", code: 0, killed: false, truncated: false };
		};
		const pi = { exec } as ExtensionAPI;
		const discovery = new Discovery(
			pi,
			{ ...readSettings(), identity: host, groups: { acp1: "*.lfg.acp1", acp2, acpx: "*.lfg.acpx" } },
			"test",
		);
		const { servers } = await discovery.scan();
		expect(prefixes).toEqual(acp2 === "*.lfg.acp2" ? ["lfg.acp1", "lfg.acpx", "lfg.acp2"] : ["lfg.acp1", "lfg.acpx"]);
		expect(servers).toMatchObject([
			{ target: issuer, version: 2, models: [{ id: "hydrogen", name: "ACPx Hydrogen" }] },
		]);
	});

	it("rejects stale, settled, or mismatched advertisements", () => {
		expect(readOffer(article, result({ ...ad, expires_ms: 1 }), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad, "closed"), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad, "opened", "d".repeat(64)), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad), host, 2)).toBeUndefined();
		expect(readOffer(article, result({ ...ad, id: host }), host, 1)).toBeUndefined();
	});
});
