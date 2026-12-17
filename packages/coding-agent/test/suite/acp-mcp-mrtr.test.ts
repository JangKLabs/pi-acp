import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acpMcpHandler, buildAcpMcpBackend } from "../../src/extensions/acp/mcp-over-acp.ts";

const provider = fileURLToPath(new URL("../fixtures/acp-mrtr-provider.mjs", import.meta.url));
const capabilities = "io.modelcontextprotocol/clientCapabilities";
const meta = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	[capabilities]: {},
};
const progressMeta = { ...meta, "io.modelcontextprotocol/progressToken": "tok-1" };
const form = { elicitation: { form: {} } };
const tool = { name: "read_marker", arguments: {} };
const formCall = { ...tool, _meta: { ...meta, [capabilities]: form } };

describe("ACP MCP-over-ACP MRTR passthrough", () => {
	let dir: string | undefined;
	let backend: Awaited<ReturnType<typeof buildAcpMcpBackend>> | undefined;

	afterEach(async () => {
		await backend?.dispose();
		backend = undefined;
		vi.unstubAllEnvs();
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	async function setup(mode: string): Promise<string> {
		dir = mkdtempSync(join(tmpdir(), "pi-acp-mrtr-"));
		const secret = `marker-${Math.random().toString(36).slice(2)}`;
		writeFileSync(join(dir, "secret"), secret);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { checks: { command: process.execPath, args: [provider, dir, mode] } } }),
		);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		backend = await buildAcpMcpBackend(["checks"], dir);
		return secret;
	}

	function call(requestId: string, params: Record<string, unknown>, notes: { m: string; p: unknown }[]) {
		return acpMcpHandler(backend!)({
			requestId,
			method: "tools/call",
			params,
			signal: new AbortController().signal,
			notify: async (m, p) => {
				notes.push({ m, p });
			},
		});
	}

	function providerLog() {
		return readFileSync(join(dir!, "provider.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	it("negotiates form input per call and forwards one typed answer on a fresh request", async () => {
		const secret = await setup("form");
		const [first, other] = await Promise.all([
			call("ask", formCall, []),
			call("other", { ...tool, _meta: { ...meta, [capabilities]: { elicitation: { url: {} } } } }, []),
		]);
		expect(first.result).toMatchObject({
			resultType: "input_required",
			requestState: expect.any(String),
			inputRequests: {
				choice: {
					method: "elicitation/create",
					params: {
						mode: "form",
						message: "Choose seats",
						requestedSchema: {
							type: "object",
							properties: { seat: { type: "string", enum: ["window", "aisle"] }, count: { type: "integer" } },
							required: ["seat", "count"],
						},
					},
				},
			},
		});
		expect(other.result).toMatchObject({ isError: true, content: [{ text: "form unavailable" }] });
		expect(providerLog().some((entry) => entry.read)).toBe(false);

		const inputResponses = { choice: { action: "accept", content: { seat: "aisle", count: 2 } } };
		const params = { ...formCall, requestState: first.result?.requestState, inputResponses };
		const second = await call("answer", params, []);
		expect(second.result).toMatchObject({ resultType: "complete", content: [{ text: secret }] });
		const calls = providerLog().filter((entry) => entry.caps);
		expect(calls).toHaveLength(3);
		expect(calls.slice(0, 2).map((entry) => entry.caps)).toEqual(expect.arrayContaining([form, {}]));
		expect(new Set(calls.map((entry) => entry.id)).size).toBe(3);
		expect(calls[2].caps).toEqual(form);
		expect(calls[2].inputResponses).toEqual(inputResponses);
		expect((await call("replay", params, [])).error?.code).toBe(-32602);
		expect(providerLog().filter((entry) => entry.read)).toHaveLength(1);
	});

	it.each(["decline", "cancel"])("forwards %s without executing the read", async (action) => {
		await setup("form");
		// An empty elicitation object declares form support, but only for this hop.
		const first = await call("ask", { ...tool, _meta: { ...meta, [capabilities]: { elicitation: {} } } }, []);
		const params = {
			...tool,
			_meta: meta,
			requestState: first.result?.requestState,
			inputResponses: { choice: { action } },
		};
		const second = await call("answer", params, []);
		expect(second.result).toMatchObject({ resultType: "complete", content: [{ text: action }] });
		expect(
			providerLog()
				.filter((entry) => entry.caps)
				.map((entry) => entry.caps),
		).toEqual([form, {}]);
		expect(providerLog().some((entry) => entry.read)).toBe(false);
	});

	it("preserves the provider's error for a malformed answer without retrying", async () => {
		await setup("form");
		const first = await call("ask", formCall, []);
		const inputResponses = { choice: { action: "accept", content: { seat: "aisle", count: "2" } } };
		const second = await call(
			"answer",
			{ ...formCall, requestState: first.result?.requestState, inputResponses },
			[],
		);
		expect(second.error?.code).toBe(-32602);
		expect(providerLog().filter((entry) => entry.method === "tools/call")).toHaveLength(2);
		expect(providerLog().some((entry) => entry.read)).toBe(false);
	});

	it("does not forward a URL request to a form-only caller", async () => {
		await setup("url");
		const first = await call("ask", formCall, []);
		expect(first.result).toMatchObject({ resultType: "complete", isError: true });
		expect(first.result).not.toHaveProperty("inputRequests");
	});

	it("carries input_required through and completes the second round with the exact read", async () => {
		const secret = await setup("state");
		const notes: { m: string; p: unknown }[] = [];
		const first = await call("r1", { ...tool, _meta: progressMeta }, notes);
		expect(first.error).toBeUndefined();
		expect((first.result as Record<string, unknown>).resultType).toBe("input_required");
		const state = (first.result as Record<string, unknown>).requestState;
		expect(typeof state).toBe("string");
		const second = await call("r2", { ...tool, requestState: state, _meta: progressMeta }, notes);
		expect(second.error).toBeUndefined();
		const result = second.result as Record<string, unknown>;
		expect(result.isError).toBeFalsy();
		const text = (result.content as { text: string }[]).map((c) => c.text).join("");
		expect(text).toBe(secret);
		const log = providerLog();
		expect(log.some((e) => e.stateMatch === true && e.fresh === true)).toBe(true);
		expect(log.some((e) => e.read === true)).toBe(true);
	});

	it("bridges upstream progress to the agent under the agent's own token", async () => {
		await setup("plain");
		const notes: { m: string; p: unknown }[] = [];
		const res = await call("p1", { ...tool, _meta: progressMeta }, notes);
		expect(res.error).toBeUndefined();
		const progress = notes.filter((n) => n.m === "notifications/progress");
		expect(progress.length).toBeGreaterThanOrEqual(2);
		expect(progress.every((n) => (n.p as Record<string, unknown>).progressToken === "tok-1")).toBe(true);
		expect(progress.map((n) => (n.p as Record<string, unknown>).progress)).toEqual([1, 2]);
	});
});
