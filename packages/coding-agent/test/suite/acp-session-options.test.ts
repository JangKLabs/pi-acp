import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { readSettings } from "../../src/extensions/roger/discovery.ts";
import roger from "../../src/extensions/roger/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-session-options-agent.mjs", import.meta.url));
const route = "acp2/fixture";
const selected = { mode: "review", thought_level: "high" };
const append = "fixture session instructions";
// A decodable 1×1 PNG, also used by Pi's normalized input tests.
const image = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
};
const row = {
	key: `${route}/fixture`,
	target: "fixture",
	harness: "fixture",
	harness_label: "Fixture",
	acp_version: 2,
	model_id: "fixture",
	display_name: "Fixture",
	transport: "local",
};
const setting = (set: string, value: string) => ({ set, type: "id", value });

function fixture(scenario = "normal", remote = false) {
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-options-"));
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	vi.stubEnv("PI_OPTIONS_FIXTURE", peer);
	vi.stubEnv("PI_OPTIONS_NODE", process.execPath);
	vi.stubEnv("PI_OPTIONS_SCENARIO", scenario);
	writeFileSync(
		join(dir, "catalog"),
		JSON.stringify({ version: 1, models: [{ ...row, transport: remote ? "remote" : "local" }] }),
	);
	writeFileSync(
		join(dir, "roger"),
		`#!/bin/sh
D="$PI_CODING_AGENT_DIR"
case "$*" in
  'acp list --json --no-probe') exec cat "$D/catalog" ;;
  'acp open acp2/fixture/fixture') exec "$PI_OPTIONS_NODE" "$PI_OPTIONS_FIXTURE" "$D/wire" "$PI_OPTIONS_SCENARIO" ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	const faux = registerFauxProvider({});
	let active: AgentSession | undefined;
	let file: string | undefined;
	async function close() {
		if (!active) return;
		await active.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		file = active.sessionManager.getSessionFile();
		active.dispose();
		active = undefined;
	}
	return {
		dir,
		async open(sessionOptions: object, loan = false) {
			await close();
			writeFileSync(
				join(dir, "roger.json"),
				JSON.stringify({
					sessionOptions: { [route]: sessionOptions },
					...(loan && { piTools: { [route]: ["read"] } }),
				}),
			);
			const sessionManager = file ? SessionManager.open(file) : SessionManager.create(dir, join(dir, "sessions"));
			// Resume identity includes cwd, so use the same sandbox across SDK sessions.
			const extensionsResult = await createTestExtensionsResult([roger], dir);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				model: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
				sessionManager,
				resourceLoader: createTestResourceLoader({ extensionsResult }),
			});
			active = session;
			await session.bindExtensions({ mode: "print" });
			const model = session.modelRuntime.getModel("ACP2", "fixture/fixture");
			expect(model).toBeDefined();
			await session.setModel(model!);
			return session;
		},
		wire: () =>
			readFileSync(join(dir, "wire"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		async cleanup() {
			await close();
			faux.unregister();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe.skipIf(process.platform === "win32")("local Roger ACP2 session options", () => {
	it("selects the model first, applies negotiated selectors only as needed, and merges metadata on new and resume", async () => {
		const f = fixture();
		const options = { config: selected, systemPromptAppend: append };
		const meta = { eagerMcpServers: ["pi"], systemPrompt: { append } };
		try {
			const first = await f.open(options, true);
			await first.prompt("one");
			await first.prompt("drift");
			await first.prompt("after drift");
			const resumed = await f.open(options, true);
			await resumed.prompt("resumed");
			const changed = await f.open({ ...options, systemPromptAppend: "different instruction" }, true);
			await changed.prompt("changed");
			expect(f.wire()).toEqual([
				{ setup: "session/new", meta },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				{ prompt: "one" },
				{ prompt: "drift" },
				setting("thought_level", "high"),
				{ prompt: "after drift" },
				{ setup: "session/resume", meta },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				{ prompt: "resumed" },
				{ setup: "session/new", meta: { ...meta, systemPrompt: { append: "different instruction" } } },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				{ prompt: "changed" },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it.each([
		{ scenario: "normal", thought_level: "unsupported", sent: false, error: /thought_level.*not offered/ },
		{ scenario: "mismatch", thought_level: "high", sent: true, error: /thought_level.*did not confirm/ },
	])(
		"does not dispatch after an unsupported or unconfirmed choice ($scenario)",
		async ({ scenario, thought_level, sent, error }) => {
			const f = fixture(scenario);
			try {
				const session = await f.open({ config: { thought_level } });
				await session.prompt("do not dispatch");
				expect(session.messages.at(-1)).toMatchObject({
					stopReason: "error",
					errorMessage: expect.stringMatching(error),
				});
				expect(f.wire()).toEqual([
					{ setup: "session/new" },
					setting("model", "fixture"),
					...(sent ? [setting("thought_level", "high")] : []),
				]);
			} finally {
				await f.cleanup();
			}
		},
	);

	it("applies Pi thinking choices per turn on the same session; rejects an unsupported choice without replay", async () => {
		const f = fixture();
		const levels = ["low", "medium", "high", "xhigh"];
		const options = { thinkingLevels: levels, config: { mode: "review" } };
		try {
			const session = await f.open(options);
			expect(session.getAvailableThinkingLevels()).toEqual(levels);
			session.setThinkingLevel("medium");
			await session.prompt("medium turn");
			expect(session.messages.at(-1)).toMatchObject({ thinkingLevel: "medium" });
			session.setThinkingLevel("high");
			await session.prompt("high turn");
			await session.prompt("still high");
			session.setThinkingLevel("xhigh");
			await session.prompt("do not dispatch");
			expect(session.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringMatching(/thought_level.*xhigh.*not offered/),
			});
			session.setThinkingLevel("low");
			await session.prompt("low after rejection");
			const changed = await f.open({ ...options, thinkingLevels: ["low", "medium"] });
			changed.setThinkingLevel("low");
			await changed.prompt("changed list");
			expect(f.wire()).toEqual([
				{ setup: "session/new" },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "medium"),
				{ prompt: "medium turn" },
				setting("thought_level", "high"),
				{ prompt: "high turn" },
				{ prompt: "still high" },
				setting("thought_level", "low"),
				{ prompt: "low after rejection" },
				{ setup: "session/new" },
				setting("model", "fixture"),
				setting("mode", "review"),
				{ prompt: "changed list" },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it("rejects combining Pi thinking levels with a fixed guest thought level", async () => {
		const f = fixture();
		try {
			writeFileSync(
				join(f.dir, "roger.json"),
				JSON.stringify({
					sessionOptions: { [route]: { thinkingLevels: ["low", "high"], config: { thought_level: "high" } } },
				}),
			);
			expect(() => readSettings()).toThrow(/thinkingLevels cannot be combined with config.thought_level/);
		} finally {
			await f.cleanup();
		}
	});

	it("forwards only the current normalized image blocks, in order, including image-only input", async () => {
		const f = fixture("images");
		try {
			const session = await f.open({ images: true });
			expect(session.model?.input).toEqual(["text", "image"]);
			const blocks = [{ type: "text" as const, text: "before" }, image, { type: "text" as const, text: "after" }];
			await session.agent.prompt({ role: "user", content: blocks, timestamp: Date.now() });
			await session.prompt("", { images: [image] });
			await session.prompt("next text");
			expect(f.wire()).toEqual([
				{ setup: "session/new" },
				setting("model", "fixture"),
				{ blocks },
				{ blocks: [image] },
				{ prompt: "next text" },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it("fails explicitly before dispatch if opted-in image support was not negotiated", async () => {
		const f = fixture();
		try {
			const session = await f.open({ images: true });
			await session.prompt("not text-only", { images: [image] });
			expect(session.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringMatching(/did not advertise image prompts/),
			});
			await session.prompt("plain works");
			expect(f.wire()).toEqual([{ setup: "session/new" }, setting("model", "fixture"), { prompt: "plain works" }]);
		} finally {
			await f.cleanup();
		}
	});

	it.each([false, true])("does not send images on non-opted-in and remote routes (remote=%s)", async (remote) => {
		const f = fixture("images", remote);
		try {
			const session = await f.open(remote ? { images: true } : {});
			expect(session.model?.input).toEqual(["text"]);
			await session.prompt("keep the text", { images: [image] });
			expect(f.wire()).toEqual([{ setup: "session/new" }, setting("model", "fixture"), { prompt: "keep the text" }]);
		} finally {
			await f.cleanup();
		}
	});

	it.each([false, true])("preserves defaults and ignores controls on remote routes (remote=%s)", async (remote) => {
		const f = fixture("normal", remote);
		try {
			const session = await f.open(remote ? { config: selected, systemPromptAppend: append } : {});
			await session.prompt("unchanged");
			expect(f.wire()).toEqual([{ setup: "session/new" }, setting("model", "fixture"), { prompt: "unchanged" }]);
		} finally {
			await f.cleanup();
		}
	});
});
