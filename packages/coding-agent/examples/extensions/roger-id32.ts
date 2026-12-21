/**
 * Load with `pi-acp -e ./examples/extensions/roger-id32.ts` and run /roger-id32.
 * Requires roger and node on PATH. Only the local control handshake runs; the
 * dummy donor waits for EOF. No provider, Wilco, ACP session or model request.
 *
 * Roger pins the owner ID32, verifies its challenge proof and signs the reply
 * with a fresh attachment identity and the binding's enrollment key. The
 * extension only needs the public identity and epoch, not the signing keys.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);

async function demonstrate(root: string): Promise<string> {
	const config = join(root, "targets.json");
	const target = {
		id: "demo",
		harness_label: "Inert",
		transport: "local",
		command: ["node", "-e", "process.stdin.resume()"],
	};
	await writeFile(config, JSON.stringify({ targets: [target] }));
	const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, XDG_STATE_HOME: root };
	const binding = ["--binding", "example", "--config", config];
	const ownerArgs = ["acpx", "owner", "--key", "demo/local", ...binding];
	const owner = spawn("roger", ownerArgs, { cwd: root, env, stdio: "ignore", timeout: 20_000 });
	const finished = once(owner, "close").then(
		([code]) => code,
		(error: Error) => error,
	);
	try {
		// Only this owner writes to the new state root. Wait for its socket marker.
		const owners = join(root, "roger-acp", "owner");
		let dir: string | undefined;
		for (let i = 0; i < 200 && owner.exitCode === null && owner.pid; i++) {
			const [slot] = existsSync(owners) ? await readdir(owners) : [];
			if (slot && existsSync(join(owners, slot, "sock"))) {
				dir = join(owners, slot);
				break;
			}
			await delay(25);
		}
		assert(dir, "Roger owner did not start; check roger and node on PATH");
		const identity = JSON.parse(await readFile(join(dir, "pid"), "utf8"));
		assert.equal(identity.pid, owner.pid);
		assert.match(identity.client, /^[0-9a-f]{64}$/);
		assert.match(identity.epoch, /^[0-9a-f]{64}$/);

		function control(args: string[], epoch: string) {
			const request = run("roger", args, {
				cwd: root,
				env: { ...env, ROGER_ACP_OWNER_EPOCH: epoch },
				timeout: 8000,
			});
			// The adapter completes mutual authentication before interpreting EOF as detach.
			request.child.stdin?.end();
			return request;
		}
		const open = ["acpx", "open", "--managed", "demo/local", ...binding];
		await control(open, identity.epoch);
		const wrongEpoch = (identity.epoch.startsWith("0") ? "1" : "0") + identity.epoch.slice(1);
		await assert.rejects(control(open, wrongEpoch), /owner epoch or profile mismatch/);
		await control(open, identity.epoch);
		await control([...ownerArgs, "--terminate"], identity.epoch);
		assert.equal(await finished, 0);
		const record = JSON.parse(await readFile(join(dir, "teardown.json"), "utf8"));
		assert.equal(record.owner.client, identity.client);
		assert.equal(record.owner.epoch, identity.epoch);
		assert.equal(record.generations, 2);
		assert.equal(record.reason, "terminate");
		return `Roger owner ${identity.client}: ${record.generations} attachments, mismatched epoch refused`;
	} finally {
		if (owner.pid && owner.exitCode === null && owner.signalCode === null) owner.kill();
		await finished;
	}
}

export default function rogerId32(pi: ExtensionAPI) {
	pi.registerCommand("roger-id32", {
		description: "Exercise two signed Roger attachments in disposable local state",
		handler: async (_, ctx) => {
			// Keep the Unix socket path short even with a long macOS TMPDIR.
			const root = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "id32-"));
			try {
				ctx.ui.notify(await demonstrate(root), "info");
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	});
}
