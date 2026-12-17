import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acpMcpHandler, buildAcpMcpBackend } from "../../src/extensions/acp/mcp-over-acp.ts";

const provider = fileURLToPath(new URL("../fixtures/acp-mrtr-provider.mjs", import.meta.url));
const meta = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
	"io.modelcontextprotocol/progressToken": "tok-1",
};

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

	it("carries input_required through and completes the second round with the exact read", async () => {
		const secret = await setup("state");
		const notes: { m: string; p: unknown }[] = [];
		const first = await call("r1", { name: "read_marker", arguments: {}, _meta: meta }, notes);
		expect(first.error).toBeUndefined();
		expect((first.result as Record<string, unknown>).resultType).toBe("input_required");
		const state = (first.result as Record<string, unknown>).requestState;
		expect(typeof state).toBe("string");
		const second = await call("r2", { name: "read_marker", arguments: {}, requestState: state, _meta: meta }, notes);
		expect(second.error).toBeUndefined();
		const result = second.result as Record<string, unknown>;
		expect(result.isError).toBeFalsy();
		const text = (result.content as { text: string }[]).map((c) => c.text).join("");
		expect(text).toBe(secret);
		const log = readFileSync(join(dir!, "provider.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(log.some((e) => e.stateMatch === true && e.fresh === true)).toBe(true);
		expect(log.some((e) => e.read === true)).toBe(true);
	});

	it("bridges upstream progress to the agent under the agent's own token", async () => {
		await setup("plain");
		const notes: { m: string; p: unknown }[] = [];
		const res = await call("p1", { name: "read_marker", arguments: {}, _meta: meta }, notes);
		expect(res.error).toBeUndefined();
		const progress = notes.filter((n) => n.m === "notifications/progress");
		expect(progress.length).toBeGreaterThanOrEqual(2);
		expect(progress.every((n) => (n.p as Record<string, unknown>).progressToken === "tok-1")).toBe(true);
		expect(progress.map((n) => (n.p as Record<string, unknown>).progress)).toEqual([1, 2]);
	});
});
