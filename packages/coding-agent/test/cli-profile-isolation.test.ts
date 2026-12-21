import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sourceResolver = new URL("../src/experimental/source-resolver.ts", import.meta.url).href;

function addProfile(dir: string, id: string) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					apiKey: "test",
					models: [{ id }],
				},
			},
		}),
	);
}

test("the ACP CLI ignores the stock profile and honors its own profile overrides", () => {
	const home = mkdtempSync(join(tmpdir(), "pi-acp-profiles-"));
	try {
		const stock = join(home, ".pi", "agent");
		const fork = join(home, ".pi-acp", "agent");
		const override = join(home, "override");
		for (const [dir, id] of [
			[stock, "profile-stock"],
			[fork, "profile-acp"],
			[override, "profile-override"],
		] as const) {
			addProfile(dir, id);
		}
		function list(envOverride = {}, args: string[] = []) {
			return execFileSync(
				process.execPath,
				["--import", sourceResolver, cli, "--list-models", "profile-", ...args],
				{
					cwd: home,
					encoding: "utf8",
					env: {
						PATH: process.env.PATH,
						SystemRoot: process.env.SystemRoot,
						HOME: home,
						USERPROFILE: home,
						APPDATA: home,
						LOCALAPPDATA: home,
						XDG_CONFIG_HOME: home,
						XDG_CACHE_HOME: home,
						PI_ACP_OFFLINE: "1",
						// Inherited from stock Pi; it must not select this profile in Pi-ACP.
						PI_CODING_AGENT_DIR: stock,
						...envOverride,
					},
					stdio: ["ignore", "pipe", "pipe"],
					timeout: 15_000,
				},
			);
		}
		const defaultProfile = list();
		expect(defaultProfile).toContain("profile-acp");
		expect(defaultProfile).not.toContain("profile-stock");
		expect(list({ PI_ACP_CODING_AGENT_DIR: override })).toContain("profile-override");
		expect(list({ PI_ACP_CODING_AGENT_DIR: fork }, ["--agent-dir", override])).toContain("profile-override");
		// A copied bundle can lack the package manifest. Its profile still owns Roger route policy.
		const detached = { PI_ACP_PACKAGE_DIR: join(home, "no-manifest") };
		expect(list(detached)).toContain("profile-acp");
		expect(list({ ...detached, PI_ACP_CODING_AGENT_DIR: override })).toContain("profile-override");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 60_000);
