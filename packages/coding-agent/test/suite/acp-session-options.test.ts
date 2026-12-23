import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const route = "fixture";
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
	// A route whose only model is "default" needs no selector from the peer.
	const modelId = scenario === "nomodel" ? "default" : "fixture";
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	vi.stubEnv("PI_ACP_OPTIONS_FIXTURE", peer);
	vi.stubEnv("PI_ACP_OPTIONS_NODE", process.execPath);
	vi.stubEnv("PI_ACP_OPTIONS_SCENARIO", scenario);
	writeFileSync(
		join(dir, "catalog"),
		JSON.stringify({
			version: 1,
			models: [{ ...row, key: `${route}/${modelId}`, model_id: modelId, transport: remote ? "remote" : "local" }],
		}),
	);
	writeFileSync(
		join(dir, "roger"),
		`#!/bin/sh
D="$PI_ACP_CODING_AGENT_DIR"
case "$*" in
  'acp list --stream') exec sed '1s/^{/{"event":"listing",/' "$D/catalog" ;;
  'acp open fixture/'*) exec "$PI_ACP_OPTIONS_NODE" "$PI_ACP_OPTIONS_FIXTURE" "$D/wire" "$PI_ACP_OPTIONS_SCENARIO" ;;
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
			const model = session.modelRuntime.getModel("ACPx", `fixture/${modelId}`);
			expect(model).toBeDefined();
			await session.setModel(model!);
			return session;
		},
		// A refused session never reaches the peer, so there is no wire to read.
		wire: () =>
			(existsSync(join(dir, "wire")) ? readFileSync(join(dir, "wire"), "utf8").trim().split("\n") : [])
				.filter(Boolean)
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
		const systemPrompt = { mode: "append", content: [{ type: "text", text: append }] };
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
				{ setup: "session/new", systemPrompt },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				{ prompt: "one" },
				{ prompt: "drift" },
				setting("thought_level", "high"),
				{ prompt: "after drift" },
				{ setup: "session/resume", systemPrompt },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				{ prompt: "resumed" },
				{
					setup: "session/new",
					systemPrompt: { ...systemPrompt, content: [{ type: "text", text: "different instruction" }] },
				},
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				{ prompt: expect.stringMatching(/\[User\]: resumed.*Current request:\nchanged$/s) },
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
				{
					prompt: expect.stringMatching(
						/^(?!.*do not dispatch).*low after rejection.*Current request:\nchanged list$/s,
					),
				},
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

	it.each([true, undefined])("forwards only current live image blocks with images=%s", async (images) => {
		const f = fixture("images");
		try {
			const session = await f.open({ images });
			if (images) expect(session.model?.input).toEqual(["text", "image"]);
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

	it("sends a standard append and the extra directories when the peer advertises them", async () => {
		const f = fixture("systemprompt");
		const dirs = [f.dir];
		const standard = {
			mode: "append",
			content: [{ type: "text", text: append }],
		};
		try {
			const first = await f.open(
				{ config: selected, systemPromptAppend: append, additionalDirectories: dirs },
				true,
			);
			await first.prompt("one");
			expect(f.wire()[0]).toEqual({
				setup: "session/new",
				systemPrompt: standard,
				dirs,
			});
			// The same route resumes; other directories are a different endpoint and open a new session.
			const same = await f.open({ config: selected, systemPromptAppend: append, additionalDirectories: dirs }, true);
			await same.prompt("two");
			const other = await f.open(
				{ config: selected, systemPromptAppend: append, additionalDirectories: [tmpdir()] },
				true,
			);
			await other.prompt("three");
			expect(f.wire().filter((entry) => entry.setup)).toEqual([
				{ setup: "session/new", systemPrompt: standard, dirs },
				{ setup: "session/resume", systemPrompt: standard, dirs },
				{ setup: "session/new", systemPrompt: standard, dirs: [tmpdir()] },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it("sends only the standard append when no loan or Agy metadata applies", async () => {
		const f = fixture("systemprompt");
		try {
			const session = await f.open({ systemPromptAppend: append });
			await session.prompt("no metadata");
			expect(f.wire().filter((entry) => entry.setup)).toEqual([
				{ setup: "session/new", systemPrompt: { mode: "append", content: [{ type: "text", text: append }] } },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it("does not open a session with extra directories the peer did not advertise", async () => {
		const f = fixture("normal");
		try {
			const session = await f.open({ additionalDirectories: [f.dir] });
			await session.prompt("do not dispatch");
			expect(session.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringMatching(/did not advertise capabilities\.session\.additionalDirectories/),
			});
			expect(f.wire()).toEqual([]);
		} finally {
			await f.cleanup();
		}
	});

	it.each([
		{ scenario: "speed", set: { set: "speed", type: "id", value: "fast" }, skip: false },
		{ scenario: "speed-codex", set: { set: "fast-mode", type: "id", value: "fast" }, skip: false },
		{ scenario: "speed-grok", set: { set: "fast-mode", type: "id", value: "true" }, skip: false },
		{ scenario: "speed-claude", set: { set: "fast", type: "boolean", value: true }, skip: false },
		// Already at the requested value: nothing is sent and nothing is rejected.
		{ scenario: "speed-claude", set: undefined, skip: true },
	])("applies fast mode to a $scenario peer and reads it back (skip=%s)", async ({ scenario, set, skip }) => {
		const f = fixture(scenario);
		try {
			const session = await f.open({ config: skip ? { speed: false } : { speed: true } });
			await session.prompt("fast");
			expect(f.wire()).toEqual([
				{ setup: "session/new" },
				setting("model", "fixture"),
				...(set ? [set] : []),
				{ prompt: "fast" },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it.each([
		{ scenario: "speed", speed: "turbo" },
		{ scenario: "speed-codex", speed: "turbo" },
		{ scenario: "speed-grok", speed: "maybe" },
		{ scenario: "speed-claude", speed: "on-demand" },
	])("does not dispatch an unrecognized fast-mode value ($scenario, %s)", async ({ scenario, speed }) => {
		const error = /speed.*not a fast-mode value/;
		const f = fixture(scenario);
		try {
			const session = await f.open({ config: { speed } });
			await session.prompt("do not dispatch");
			expect(session.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringMatching(error),
			});
			expect(f.wire().filter((entry) => entry.prompt)).toEqual([]);
			expect(f.wire().filter((entry) => entry.set && entry.set !== "model")).toEqual([]);
		} finally {
			await f.cleanup();
		}
	});

	it("applies speed after mode and thought level and keeps them confirmed", async () => {
		const f = fixture("speed");
		try {
			const session = await f.open({ config: { ...selected, speed: "fast" } });
			await session.prompt("sped up");
			expect(f.wire()).toEqual([
				{ setup: "session/new" },
				setting("model", "fixture"),
				setting("mode", "review"),
				setting("thought_level", "high"),
				setting("speed", "fast"),
				{ prompt: "sped up" },
			]);
		} finally {
			await f.cleanup();
		}
	});

	it("does not dispatch when applying speed resets the mode", async () => {
		const f = fixture("speed-clobber");
		try {
			const session = await f.open({ config: { ...selected, speed: "fast" } });
			await session.prompt("do not dispatch");
			expect(session.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringMatching(/mode.*did not confirm/),
			});
			expect(f.wire().filter((entry) => entry.prompt)).toEqual([]);
		} finally {
			await f.cleanup();
		}
	});

	it("needs no model selector for a route whose only model is the default", async () => {
		const f = fixture("nomodel");
		try {
			const session = await f.open({});
			await session.prompt("plain");
			expect(f.wire()).toEqual([{ setup: "session/new" }, { prompt: "plain" }]);
		} finally {
			await f.cleanup();
		}
	});

	it("does not send images when explicitly disabled", async () => {
		const f = fixture("images");
		try {
			const session = await f.open({ images: false });
			expect(session.model?.input).toEqual(["text"]);
			await session.prompt("keep the text", { images: [image] });
			expect(f.wire()).toEqual([{ setup: "session/new" }, setting("model", "fixture"), { prompt: "keep the text" }]);
		} finally {
			await f.cleanup();
		}
	});

	it("preserves defaults when no control is configured", async () => {
		const f = fixture("normal");
		try {
			const session = await f.open({});
			await session.prompt("unchanged");
			expect(f.wire()).toEqual([{ setup: "session/new" }, setting("model", "fixture"), { prompt: "unchanged" }]);
		} finally {
			await f.cleanup();
		}
	});
});
