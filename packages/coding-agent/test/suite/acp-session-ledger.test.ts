import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InsertedUserInput } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { registerAgent } from "../../src/extensions/acp/index.ts";
import {
	ACP_SESSION,
	endpointKey,
	resumeId,
	routeKey,
	unsentUserCount,
	unsentUserInputs,
} from "../../src/extensions/acp/resume.ts";
import { AcpSessionLedger, sessionLedgerFile, sessionLedgerRoot } from "../../src/extensions/acp/session-ledger.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-cancel-agent.mjs", import.meta.url));

describe("ACP session ledger", () => {
	let dir: string;
	let state: string;
	let file: string | undefined;
	let first: Harness | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-acp-ledger-"));
		state = join(dir, "state");
		vi.stubEnv("XDG_STATE_HOME", state);
		file = undefined;
	});

	afterEach(async () => {
		await shutdown();
		rmSync(dir, { recursive: true, force: true });
	});

	async function shutdown() {
		const old = first;
		if (!old) return;
		first = undefined;
		await old.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		file = old.sessionManager.getSessionFile();
		old.cleanup();
	}

	const launch = () => ({ command: process.execPath, args: [peer, dir], cwd: dir });

	async function start(manager?: SessionManager) {
		const harness = await createHarness({
			sessionManager: manager ?? SessionManager.create(dir, join(dir, "sessions")),
			extensionFactories: [
				(pi) => {
					registerAgent(pi, acpV2, "worker", launch());
				},
			],
		});
		first = harness;
		await harness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({}) });
		await harness.session.setModel(harness.session.modelRuntime.getModel(acpV2.provider, "worker")!);
		return harness;
	}

	const local = (harness: Harness) => harness.sessionManager.getSessionId();
	const ledgerFile = (harness: Harness) => sessionLedgerFile(sessionLedgerRoot(), local(harness));
	const read = (harness: Harness) =>
		existsSync(ledgerFile(harness)) ? JSON.parse(readFileSync(ledgerFile(harness), "utf8")) : undefined;
	const remote = () => readFileSync(join(dir, "remote"), "utf8");
	const wire = (method: string) =>
		(existsSync(join(dir, "wire")) ? readFileSync(join(dir, "wire"), "utf8").trim().split("\n") : [])
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.filter((frame) => frame.method === method);
	const checkpoints = (harness: Harness) =>
		harness.sessionManager
			.getEntries()
			.filter(
				(entry) =>
					entry.type === "custom" &&
					entry.customType === ACP_SESSION &&
					(entry.data as { remote?: string } | null)?.remote !== undefined,
			);

	// The turn is held once the peer has the prompt and Pi is streaming; the fixture never answers "wait" by itself.
	async function hold(harness: Harness) {
		const done = harness.session.prompt("wait");
		await vi.waitFor(() =>
			expect(wire("session/prompt").at(-1)?.params.prompt).toEqual([{ type: "text", text: "wait" }]),
		);
		return done;
	}

	it("binds the remote session before the turn settles without adding a transcript checkpoint", async () => {
		const harness = await start();
		const done = hold(harness);
		await vi.waitFor(() => expect(existsSync(ledgerFile(harness))).toBe(true));
		expect(read(harness)).toMatchObject({
			version: 1,
			localSessionId: local(harness),
			sessionFile: harness.sessionManager.getSessionFile(),
			provider: acpV2.provider,
			modelId: "worker",
			route: routeKey(acpV2, "worker", launch()),
			endpoint: endpointKey(acpV2, "worker", launch()),
			remoteSessionId: remote(),
			cwd: dir,
			status: "open",
		});
		// The ledger is not a transcript checkpoint: mid-turn there is no usable resume ID yet.
		expect(checkpoints(harness)).toHaveLength(0);
		expect(resumeId(harness.sessionManager, read(harness).route, read(harness).endpoint)).toBeUndefined();
		await harness.session.abort();
		await done;
		// The aborted turn writes its own checkpoint; the settled turn adds exactly one more.
		const aborted = checkpoints(harness).length;
		await harness.session.prompt("next");
		await vi.waitFor(() => expect(read(harness)?.status).toBe("settled"));
		expect(checkpoints(harness)).toHaveLength(aborted + 1);
		expect(unsentUserCount(harness.sessionManager)).toBe(0);
		expect(resumeId(harness.sessionManager, read(harness).route, read(harness).endpoint)).toBe(remote());
	});

	it("moves through cancelled, settled, closed and resume with one creation time and remote session", async () => {
		const harness = await start();
		const done = hold(harness);
		await vi.waitFor(() => expect(read(harness)?.status).toBe("open"));
		const createdAt = read(harness).createdAt;
		await harness.session.abort();
		await done;
		await vi.waitFor(() => expect(read(harness)?.status).toBe("cancelled"));
		expect(read(harness).createdAt).toBe(createdAt);
		await harness.session.prompt("next");
		await vi.waitFor(() => expect(read(harness)?.status).toBe("settled"));
		expect(read(harness).createdAt).toBe(createdAt);
		await shutdown();
		expect(read(harness)?.status).toBe("closed");
		expect(read(harness).remoteSessionId).toBe(remote());
		const resumed = await start(SessionManager.open(file!));
		expect(local(resumed)).toBe(local(harness));
		await resumed.session.prompt("again");
		await vi.waitFor(() => expect(read(resumed)?.status).toBe("settled"));
		expect(wire("session/new")).toHaveLength(1);
		expect(wire("session/resume")).toHaveLength(1);
		expect(read(resumed)).toMatchObject({
			status: "settled",
			createdAt,
			remoteSessionId: remote(),
			sessionFile: file,
		});
	});

	it("keeps ordinary unsent input but refuses ambiguous recovery around an acknowledged instruction", () => {
		const ordinary = { role: "user", content: "unsent", timestamp: 100 } as const;
		const inserted: InsertedUserInput = {
			role: "user",
			content: "inserted",
			timestamp: 101,
			piInputDelivery: "inserted",
		};
		const third = { ...ordinary, content: "next", timestamp: 102 };
		const manager = SessionManager.inMemory();
		for (const message of [ordinary, inserted, third]) manager.appendMessage(message);
		expect(unsentUserInputs(manager, [ordinary, inserted, third])).toEqual([ordinary, third]);
		expect(unsentUserCount(manager)).toBe(2);
		expect(() => unsentUserInputs(manager, [inserted, third])).toThrow("no prompt sent");
		const sameTime = { ...inserted, timestamp: ordinary.timestamp };
		const collision = SessionManager.inMemory();
		for (const message of [ordinary, sameTime, third]) collision.appendMessage(message);
		expect(() => unsentUserInputs(collision, [sameTime, ordinary, third])).toThrow("no prompt sent");
	});

	it("indexes unsafe local session IDs by digest inside the ledger directory", () => {
		const root = join(dir, "ledger");
		const ledger = new AcpSessionLedger(root);
		const identity = {
			localSessionId: "../../outside",
			sessionFile: null,
			provider: acpV2.provider,
			modelId: "worker",
			route: "route",
			endpoint: "endpoint",
			remoteSessionId: "remote",
			cwd: dir,
		};
		ledger.record(identity, "open");
		ledger.record({ ...identity, localSessionId: "a.b-c_d" }, "open");
		for (const odd of [".", "..", "", "a/b", "é"])
			expect(sessionLedgerFile(root, odd)).toMatch(/^.*\/[0-9a-f]{64}\.json$/);
		const files = readdirSync(root).sort();
		expect(files).toHaveLength(2);
		expect(files).toContain("a.b-c_d.json");
		expect(existsSync(join(dir, "outside"))).toBe(false);
		expect(statSync(join(root, files[0]!)).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(sessionLedgerFile(root, "../../outside"), "utf8"))).toMatchObject(identity);
		// A different remote session for the same local session starts a new record.
		const opened = JSON.parse(readFileSync(sessionLedgerFile(root, "../../outside"), "utf8"));
		ledger.record({ ...identity, remoteSessionId: "other" }, "settled");
		const replaced = JSON.parse(readFileSync(sessionLedgerFile(root, "../../outside"), "utf8"));
		expect(replaced).toMatchObject({ remoteSessionId: "other", status: "settled" });
		expect(Date.parse(replaced.createdAt)).toBeGreaterThanOrEqual(Date.parse(opened.createdAt));
	});
});
