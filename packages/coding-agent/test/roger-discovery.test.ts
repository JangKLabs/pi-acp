import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { readOffer, readSettings, type Server } from "../src/extensions/roger/discovery.ts";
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
		const key = "roger/gemini-4-hydrogen";
		expect(live.size).toBe(2);
		expect(live.get(key)).toMatchObject({
			name: "Gemini 4 Hydrogen",
			server: { target: issuer, version: 2 },
			aliases: [
				{ provider: "ACP1", id: "gemini-4-hydrogen" },
				{ provider: "ACP2", id: "gemini-4-hydrogen" },
			],
		});
		expect(live.get(`roger/${digest}/gemini-4-hydrogen`)).toMatchObject({
			modelId: "gemini-4-hydrogen",
			server: other,
			aliases: [{ provider: "ACP1", id: `gemini-4-hydrogen@${digest.slice(0, 12)}` }],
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
		expect(live.has("roger/agy/hydrogen")).toBe(false);
		expect(live.get(`roger/${issuer}/agy/hydrogen`)).toMatchObject({
			server,
			modelId: "agy/hydrogen",
			aliases: [{ provider: "ACP1", id: `@${issuer.slice(0, 12)}/agy/hydrogen` }],
		});
	});

	it("normalizes per-target options with bare > acp2 > acp1 precedence", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-roger-settings-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
		try {
			const routeOverrides = {
				agy: ["read"],
				"acp1/agy": ["write"],
				"acp2/agy": ["edit"],
				"acp2/claude": [],
				"acp1/claude": ["write"],
				"acp1/codex": ["read"],
			};
			writeFileSync(
				join(dir, "roger.json"),
				JSON.stringify({
					mcp: routeOverrides,
					mcpOverAcp: routeOverrides,
					piTools: routeOverrides,
					piNativePermissions: routeOverrides,
					sessionOptions: {
						"acp1/codex": { images: true },
						"acp1/claude": { images: true },
						"acp2/claude": { images: false },
					},
				}),
			);
			const opts = { agy: ["read"], claude: [], codex: ["read"] };
			const { mcp, mcpOverAcp, piTools, piNativePermissions, sessionOptions } = readSettings();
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

	it("rejects stale, settled, or mismatched advertisements", () => {
		expect(readOffer(article, result({ ...ad, expires_ms: 1 }), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad, "closed"), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad, "opened", "d".repeat(64)), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad), host, 2)).toBeUndefined();
		expect(readOffer(article, result({ ...ad, id: host }), host, 1)).toBeUndefined();
	});
});
