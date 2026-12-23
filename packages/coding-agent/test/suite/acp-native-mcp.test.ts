import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { classifyNativeMcpServers, resolveNativeMcpProfile } from "../../src/extensions/acp/mcp.ts";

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
