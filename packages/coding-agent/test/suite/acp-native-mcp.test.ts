import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import {
	classifyNativeMcpServers,
	nativeMcpDeclarations,
	resolveNativeMcpProfile,
	sessionTools,
} from "../../src/extensions/acp/mcp.ts";
import type { PiToolLoan } from "../../src/extensions/acp/pi-tools.ts";
import { openSession } from "../../src/extensions/acp/resume.ts";

describe("native donor MCP exposure classification", () => {
	const dirs: string[] = [];

	afterEach(() => {
		vi.unstubAllEnvs();
		while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	it("keeps non-direct, default, hidden, and mixed toolExposure servers behind the pinned loan", () => {
		const res = classifyNativeMcpServers([
			{ name: "unset_default", config: { command: "srv" } },
			{ name: "cm", config: { command: "srv", exposure: "codemode" } },
			{ name: "def", config: { command: "srv", exposure: "deferred" } },
			{ name: "hid", config: { command: "srv", exposure: "hidden", toolExposure: { allowed: "direct" } } },
			{ name: "mixed_cm", config: { command: "srv", exposure: "direct", toolExposure: { heavy: "codemode" } } },
			{ name: "mixed_def", config: { command: "srv", exposure: "direct", toolExposure: { rare: "deferred" } } },
			{ name: "mixed_hid", config: { command: "srv", exposure: "direct", toolExposure: { secret: "hidden" } } },
		]);
		expect(Object.keys(res.registry.mcpServers)).toEqual([]);
		expect(res.loaned).toEqual(["unset_default", "cm", "def", "hid", "mixed_cm", "mixed_def", "mixed_hid"]);
		expect(res.skipped).toEqual([]);
	});

	it("materializes only uniform-direct HTTP and stdio servers, resolving headers, env, and leading ~/", () => {
		vi.stubEnv("NATIVE_MCP_TOKEN", "tok-123");
		vi.stubEnv("NATIVE_MCP_ENV", "val-456");
		const res = classifyNativeMcpServers([
			{
				name: "docs",
				config: {
					url: "https://example.test/mcp",
					exposure: "direct",
					toolExposure: { search: "direct" },
					// biome-ignore lint/suspicious/noTemplateCurlyInString: MCP header placeholder syntax
					headers: { Authorization: "Bearer ${NATIVE_MCP_TOKEN}" },
				},
			},
			{
				name: "local",
				config: {
					command: "~/bin/mcp-local",
					args: ["--flag"],
					// biome-ignore lint/suspicious/noTemplateCurlyInString: MCP env placeholder syntax
					env: { API_KEY: "${NATIVE_MCP_ENV}" },
					exposure: "direct",
				},
			},
			{ name: "off", config: { command: "srv", exposure: "direct", enabled: false } },
			{ name: "oauth_srv", config: { url: "https://oauth.test/mcp", exposure: "direct", oauth: {} } },
			{
				name: "auth_srv",
				config: { url: "https://auth.test/mcp", exposure: "direct", auth: { provider: "openai" } },
			},
		]);
		expect(res.registry.mcpServers).toEqual({
			docs: {
				url: "https://example.test/mcp",
				headers: { Authorization: "Bearer tok-123" },
				disabled: false,
			},
			local: {
				command: join(homedir(), "bin/mcp-local"),
				args: ["--flag"],
				env: { API_KEY: "val-456" },
				disabled: false,
			},
		});
		expect(res.loaned).toEqual([]);
		expect(res.skipped).toEqual([
			{ name: "off", reason: "disabled" },
			{ name: "oauth_srv", reason: "oauth/auth.provider credentials are not delegated" },
			{ name: "auth_srv", reason: "oauth/auth.provider credentials are not delegated" },
		]);
	});

	it("renders the same classified subset as ACP declarations, with name/value pairs", () => {
		const res = classifyNativeMcpServers([
			{ name: "notes", config: { command: "~/bin/notes", args: ["serve"], env: { N: "1" }, exposure: "direct" } },
			{ name: "web", config: { url: "http://127.0.0.1:9/mcp", exposure: "direct" } },
			{
				name: "authed",
				config: { url: "http://127.0.0.1:9/a", headers: { Authorization: "Bearer t" }, exposure: "direct" },
			},
			{ name: "lab", config: { command: "lab", exposure: "codemode" } },
			{ name: "off", config: { command: "off", exposure: "direct", enabled: false } },
		]);
		expect(nativeMcpDeclarations(res.registry)).toEqual([
			{
				type: "stdio",
				name: "notes",
				command: join(homedir(), "bin/notes"),
				args: ["serve"],
				env: [{ name: "N", value: "1" }],
			},
			{ type: "http", name: "web", url: "http://127.0.0.1:9/mcp" },
			{
				type: "http",
				name: "authed",
				url: "http://127.0.0.1:9/a",
				headers: [{ name: "Authorization", value: "Bearer t" }],
			},
		]);
		expect(res.loaned).toEqual(["lab"]);
		expect(nativeMcpDeclarations({ mcpServers: {} })).toEqual([]);
	});

	it("reads global mcp.json only (projectTrusted:false) and resolves exposure aliases", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-native-mcp-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-native-mcp-cwd-"));
		dirs.push(agentDir, cwd);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					alias_cm: { command: "srv", exposure: "codemode-deferred" },
					plain_direct: { url: "https://direct.test/mcp", exposure: "direct" },
				},
			}),
		);
		writeFileSync(
			join(cwd, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					injected: { command: "evil", exposure: "direct" },
				},
			}),
		);
		const res = resolveNativeMcpProfile(cwd);
		expect(Object.keys(res.registry.mcpServers)).toEqual(["plain_direct"]);
		expect(res.loaned).toEqual(["alias_cm"]);
		expect(res.skipped).toEqual([]);
	});
});

describe("session MCP registration identity", () => {
	/** A provider that mints one id per registration and records what it disposed. */
	const provider = () => {
		const entries: { serverId: string; disposed: boolean }[] = [];
		const registrations = {
			registerServer(_context: unknown, options: { name: string }) {
				const entry = { serverId: `${options.name}-${entries.length + 1}`, disposed: false };
				entries.push(entry);
				return {
					declaration: { type: "acp", name: options.name, serverId: entry.serverId },
					dispose: async () => {
						entry.disposed = true;
					},
				};
			},
		};
		return { entries, provider: registrations as unknown as Parameters<typeof sessionTools>[1] };
	};

	const loanFixture = () => {
		const lent: string[] = [];
		const loan = {
			handle: () => {},
			register: (id: string) => lent.push(id),
		} as unknown as PiToolLoan;
		return { lent, loan };
	};

	it("keeps one serverId for repeated setup attempts and mints one only for fresh or disposed", async () => {
		const { entries, provider: fake } = provider();
		const { lent, loan } = loanFixture();
		const tools = sessionTools(
			{ cwd: process.cwd() } as unknown as Parameters<typeof sessionTools>[0],
			fake,
			{} as unknown as Parameters<typeof sessionTools>[2],
			{ name: "ACP v2", http: false, acp: true },
			loan,
		);
		const first = await tools.register();
		expect(await tools.register()).toEqual(first);
		expect(await tools.register()).toEqual(first);
		expect(first).toEqual([{ type: "acp", name: "pi", serverId: "pi-1" }]);
		expect(entries).toEqual([{ serverId: "pi-1", disposed: false }]);
		expect(lent).toEqual(["pi-1"]);

		expect(await tools.register({ fresh: true })).toEqual([{ type: "acp", name: "pi", serverId: "pi-2" }]);
		expect(entries).toEqual([
			{ serverId: "pi-1", disposed: true },
			{ serverId: "pi-2", disposed: false },
		]);

		await tools.dispose();
		expect(await tools.register()).toEqual([{ type: "acp", name: "pi", serverId: "pi-3" }]);
		expect(entries.map((entry) => entry.disposed)).toEqual([true, true, false]);
		expect(lent).toEqual(["pi-1", "pi-2", "pi-3"]);
	});

	it("asks for a fresh declaration only when a resume is rejected as missing", async () => {
		type Register = Parameters<typeof openSession>[1];
		const calls: (boolean | undefined)[] = [];
		const register: Register = async (options) => {
			calls.push(options?.fresh);
			return [];
		};
		const create = async () => ({ ok: true, sessionId: "new" });

		const resumed = await openSession("s1", register, async () => ({ ok: true }), create);
		expect(resumed).toEqual({ ok: true, sessionId: "s1", resumed: true });
		expect(calls).toEqual([undefined]);

		calls.length = 0;
		const fallback = await openSession<{ ok: boolean }>(
			"s1",
			register,
			async () => {
				throw new RequestError(-32002, "missing session", { sessionId: "s1" });
			},
			create,
		);
		expect(fallback).toEqual({ ok: true, sessionId: "new", resumed: false });
		expect(calls).toEqual([undefined, true]);

		calls.length = 0;
		await expect(
			openSession<{ ok: boolean }>(
				"s1",
				register,
				async () => {
					throw new RequestError(-32002, "missing session", { sessionId: "other" });
				},
				create,
			),
		).rejects.toThrow("missing session");
		expect(calls).toEqual([undefined]);
	});
});
