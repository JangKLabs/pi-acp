import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { checkProviderAuth, createAuthCheckModelRuntime, getProviderCredential } from "../src/cli/auth-check.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";

describe("auth check for keyless ACP routes", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-acp-auth-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("recognizes a direct agent without opening it or returning stale credentials", async () => {
		vi.stubEnv("PI_ACP_X_AGENTS", JSON.stringify({ direct: { cwd: dir, command: ["not-a-program"] } }));
		const credentials = AuthStorage.inMemory({
			ACPx: { type: "oauth", access: "old-token", refresh: "old-refresh", expires: 0 },
		});
		const runtime = await createAuthCheckModelRuntime(credentials);
		await expect(checkProviderAuth(parseArgs(["--provider", "ACPx", "--model", "direct"]), runtime)).resolves.toEqual(
			{
				status: "ready",
				provider: "ACPx",
			},
		);
		await expect(getProviderCredential("ACPx", runtime, credentials, { refresh: false })).resolves.toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"checks only pinned Roger routes, without probing or opening a session",
		async () => {
			vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
			const model = {
				key: "local/vendor/carbon",
				target: "local",
				harness: "fixture",
				harness_label: "Fixture",
				acp_version: 1,
				model_id: "vendor/carbon",
				display_name: "Carbon",
				transport: "local",
			};
			writeFileSync(
				join(dir, "roger"),
				`#!/bin/sh
echo "$*" >> "$PI_ACP_CODING_AGENT_DIR/log"
echo '${JSON.stringify({ version: 1, models: [model] })}'
`,
				{ mode: 0o755 },
			);
			const runtime = await createAuthCheckModelRuntime(AuthStorage.inMemory());
			const check = (id: string) => checkProviderAuth(parseArgs(["--model", id]), runtime);
			await expect(check("ACPx/local/vendor/carbon")).resolves.toEqual({ status: "ready", provider: "ACPx" });
			await expect(check("acpx/local/vendor/carbon")).resolves.toEqual({ status: "ready", provider: "acpx" });
			await expect(check("ACPx/local/vendor/car")).resolves.toMatchObject({ status: "not_ready" });
			expect(readFileSync(join(dir, "log"), "utf8").trim().split("\n")).toEqual(
				Array(3).fill("acp list --json --no-probe"),
			);
		},
	);
});
