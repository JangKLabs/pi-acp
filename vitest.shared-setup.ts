// Setup for test files that share a worker (`isolate: false`): each file ends with the process as it found it, so the
// files after it in the worker don't inherit its environment variables, working directory or fake timers. Code under
// test may write them itself (coding-agent's main() sets PI_ACP_OFFLINE), which vitest's unstubEnvs doesn't undo. It also
// runs the hooks support modules registered (vitest.support-hooks.ts), for each file; the isolated projects of Chord and
// Durable load it for those hooks too, their files importing the same support modules.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { runAfterEachFile, runAfterEachTest, runBeforeEachFile } from "./vitest.support-hooks.ts";

let environment: Record<string, string | undefined> = {};
let directory = "";
// The ACP session ledger writes under XDG_STATE_HOME: give it a disposable root, as test.sh isolates HOME.
let state = "";

beforeAll(() => {
	environment = { ...process.env };
	directory = process.cwd();
	state = mkdtempSync(join(tmpdir(), "pi-xdg-state-"));
});

// unstubEnvs undoes a stub after each test, so it is reapplied before each one.
beforeEach(() => {
	vi.stubEnv("XDG_STATE_HOME", state);
});

beforeAll(runBeforeEachFile);

afterEach(runAfterEachTest);

afterAll(runAfterEachFile);

afterAll(() => {
	for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
	for (const [name, value] of Object.entries(environment)) process.env[name] = value;
	if (process.cwd() !== directory) process.chdir(directory);
	vi.useRealTimers();
	rmSync(state, { recursive: true, force: true });
});
