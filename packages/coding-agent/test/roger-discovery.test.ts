import { describe, expect, it } from "vitest";
import { readOffer, type Server } from "../src/extensions/roger/discovery.ts";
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

	it("keeps identical models on different listeners and protocols independently selectable", () => {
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
		const key = "ACP1/gemini-4-hydrogen";
		expect(live.get(key)).toMatchObject({ name: "Gemini 4 Hydrogen", server });
		expect(live.get("ACP2/gemini-4-hydrogen")?.server.version).toBe(2);
		expect(live.get(`${key}@cccccccccccc`)).toMatchObject({ modelId: "gemini-4-hydrogen", server: other });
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
		expect(live.has("ACP1/agy/hydrogen")).toBe(false);
		expect([...live.values()]).toMatchObject([{ server, modelId: "agy/hydrogen" }]);
	});

	it("rejects stale, settled, or mismatched advertisements", () => {
		expect(readOffer(article, result({ ...ad, expires_ms: 1 }), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad, "closed"), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad, "opened", "d".repeat(64)), host, 1)).toBeUndefined();
		expect(readOffer(article, result(ad), host, 2)).toBeUndefined();
		expect(readOffer(article, result({ ...ad, id: host }), host, 1)).toBeUndefined();
	});
});
