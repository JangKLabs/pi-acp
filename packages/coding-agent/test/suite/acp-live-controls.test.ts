import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createAgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import acp, { registerAgent } from "../../src/extensions/acp/index.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness, createTestUiContext, getAssistantTexts } from "./harness.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-session-options-agent.mjs", import.meta.url));

async function start(pinned = false, lazy = false, behavior = "") {
	const dir = mkdtempSync(join(tmpdir(), "acp-controls-"));
	const wire = join(dir, "wire");
	const notices: string[] = [];
	const statuses = new Map<string, string | undefined>();
	const menus: string[][] = [];
	const drafts: string[] = [];
	const local = vi.fn(async () => {});
	const harness = await createHarness({
		...(behavior === "unset-effort" && { settings: { defaultThinkingLevel: "high" } }),
		extensionFactories: [
			acp,
			(pi) => {
				pi.registerCommand("review", { handler: local });
				registerAgent(pi, acpV2, "guest", {
					command: process.execPath,
					args: [peer, wire, lazy ? "mode-only" : "controls", behavior],
					cwd: dir,
					start: lazy ? "prompt" : "select",
					modelId: lazy || behavior === "agent-choice" ? undefined : "fixture",
					piTools: [],
					capabilities:
						behavior === "live-effort"
							? { thinkingLevels: ["xhigh"] }
							: behavior === "unset-effort"
								? { thinkingLevels: ["low", "medium", "high"] }
								: undefined,
					sessionOptions: pinned ? { config: { mode: "default" }, thinkingLevels: ["low", "high"] } : undefined,
				});
			},
		],
	});
	const { session } = harness;
	await session.bindExtensions({
		mode: "tui",
		uiContext: createTestUiContext({
			notify: (message) => notices.push(message),
			setStatus: (key, text) => statuses.set(key, text),
			select: async (_title, rows) => {
				menus.push(rows);
				return rows.find((row) => row.includes("review") || row.includes("archive-c2"));
			},
			setEditorText: (text) => drafts.push(text),
		}),
	});
	const prior = session.model!;
	await session.setModel(session.modelRuntime.getModel("ACPx", "guest")!);
	return {
		harness,
		session,
		prior,
		notices,
		menus,
		drafts,
		statuses,
		local,
		started: () => existsSync(wire),
		trace: () =>
			readFileSync(wire, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		async close() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("Live ACPx controls", () => {
	it.each(["/acpx-options", "/acpx-command"])("%s opens a lazy mode-only route without inference", async (first) => {
		const f = await start(false, true);
		try {
			expect(f.started()).toBe(false);
			await f.session.prompt(first);
			expect(f.started()).toBe(true);
			await f.session.prompt(first === "/acpx-options" ? "/acpx-command" : "/acpx-options");
			expect(f.notices.at(-1)).toBe("mode: default (default, review)");
			expect(f.drafts).toEqual(["/acpx-command review "]);
			await f.session.prompt("/acpx-options mode review");
			expect(f.trace()).toEqual([{ setup: "session/new" }, { set: "approval", type: "id", value: "review" }]);
			expect(f.session.messages).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it("clears stale commands after EOF and reopens the selected route on inspection, not on its own", async () => {
		const f = await start(false, true, "exit-after-set");
		try {
			await f.session.prompt("/acpx-options");
			expect(f.statuses.get("acp-commands")).toContain("(5)");
			await f.session.prompt("/acpx-options mode review");
			await vi.waitFor(() => expect(f.statuses.get("acp-commands")).toBeUndefined());
			expect(f.trace()).toHaveLength(2);
			await f.session.prompt("/acpx-options");
			expect(f.notices.at(-1)).toBe("mode: default (default, review)");
			expect(f.trace().slice(2)).toEqual([{ setup: "session/resume" }]);
			expect(f.session.messages).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it("keeps the pre-turn session ID across a failed resume instead of silently starting over", async () => {
		const f = await start(false, true, "reject-resume");
		try {
			await f.session.prompt("/acpx-options mode review");
			await vi.waitFor(() => expect(f.statuses.get("acp-commands")).toBeUndefined());
			await f.session.prompt("/acpx-options");
			await f.session.prompt("/acpx-options");
			expect(f.trace().slice(2)).toEqual([{ setup: "session/resume" }, { setup: "session/resume" }]);
			expect(f.session.messages).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it("drops a rejected resume's updates even when the replacement reuses its session ID", async () => {
		const f = await start(false, true, "reuse-id");
		try {
			await f.session.prompt("/acpx-options mode review");
			await vi.waitFor(() => expect(f.statuses.get("acp-commands")).toBeUndefined());
			await f.session.prompt("/acpx-options");
			expect(f.trace().slice(2)).toEqual([{ setup: "session/resume" }, { setup: "session/new" }]);
			expect(f.notices.at(-1)).toBe("No model, mode or thought level offered");
			expect(f.statuses.get("acp-commands")).toBeUndefined();
		} finally {
			await f.close();
		}
	});

	it("opens the first command picker on an inventory arriving just after setup", async () => {
		const f = await start(false, true, "late-commands");
		try {
			await f.session.prompt("/acpx-command");
			expect(f.drafts).toEqual(["/acpx-command review "]);
			expect(f.trace()).toEqual([{ setup: "session/new" }]);
		} finally {
			await f.close();
		}
	});

	it("distinguishes a missing command list from a withdrawal and never dispatches an unknown name", async () => {
		const f = await start(false, true, "no-commands");
		try {
			await f.session.prompt("/acpx-command");
			expect(f.notices.at(-1)).toContain("has not sent");
			await f.session.prompt("/acpx-command compact");
			expect(f.trace()).toEqual([{ setup: "session/new" }]);
		} finally {
			await f.close();
		}
	});

	it("shows negotiated values and applies grouped modes and effort without a prompt", async () => {
		const f = await start();
		try {
			await f.session.prompt("/acpx-options");
			expect(f.notices.at(-1)).toMatch(/model.*fixture[\s\S]*mode.*default.*review[\s\S]*thought_level.*low.*high/);
			await f.session.prompt("/acpx-options mode");
			await f.session.prompt("/acpx-options thought_level high");
			await f.session.prompt("/acpx-options thought_level high");
			await f.session.prompt("/acpx-options mode missing");
			expect(f.notices.at(-1)).toContain("not offered");
			expect(f.trace()).toEqual([
				{ setup: "session/new" },
				{ set: "model", type: "id", value: "fixture" },
				{ set: "approval", type: "id", value: "review" },
				{ set: "thought_level", type: "id", value: "high" },
			]);
			expect(f.session.messages).toEqual([]);
			await f.session.prompt("drift");
			await f.session.prompt("/acpx-options");
			expect(f.notices.at(-1)).toMatch(/mode: review[\s\S]*thought_level: low/);
		} finally {
			await f.close();
		}
	});

	it("keeps route pins, synchronizes Pi thinking, and won't operate on a previous model", async () => {
		const f = await start(true);
		try {
			await f.session.prompt("/acpx-options mode review");
			expect(f.notices.at(-1)).toContain("fixed");
			await f.session.prompt("/acpx-options thought_level high");
			expect(f.session.thinkingLevel).toBe("high");
			await f.session.prompt("next");
			expect(f.trace().slice(2)).toEqual([{ set: "thought_level", type: "id", value: "high" }, { prompt: "next" }]);
			await f.session.setModel(f.prior);
			await f.session.prompt("/acpx-options");
			expect(f.notices.at(-1)).toContain("No active ACPx session");
		} finally {
			await f.close();
		}
	});

	it.each(["replace", "expand"])("uses confirmed live effort instead of the probe after %s", async (change) => {
		const f = await start(false, false, "live-effort");
		try {
			const catalog = f.session.model!;
			expect(f.session.thinkingLevel).toBe("xhigh");
			await f.session.prompt(change);
			await f.session.prompt("/acpx-options thought_level low");
			expect(f.notices.at(-1)).toContain("not offered");
			await f.session.prompt("/acpx-options thought_level high");
			expect(f.session.thinkingLevel).toBe("high");
			expect(f.session.getAvailableThinkingLevels()).toEqual(change === "expand" ? ["high", "xhigh"] : ["high"]);
			expect(catalog.thinkingLevelMap?.high).toBeNull();
			await f.session.prompt("second");
			await f.session.prompt("third");
			expect(f.trace().filter((frame) => frame.effort)).toEqual([
				{ effort: "xhigh" },
				{ effort: "high" },
				{ effort: "high" },
			]);
			if (change === "expand") {
				f.session.setThinkingLevel("xhigh");
				await f.session.prompt("fourth");
				expect(f.trace().at(-1)).toEqual({ effort: "xhigh" });
			}
		} finally {
			await f.close();
		}
	});

	it("shows the current level of a sibling with no catalog levels without forcing a setter", async () => {
		const f = await start(false, false, "cold-effort");
		try {
			expect(f.session.getAvailableThinkingLevels()).toEqual(["high", "xhigh"]);
			expect(f.session.thinkingLevel).toBe("high");
			await f.session.prompt("first");
			expect(f.trace().slice(2)).toEqual([{ prompt: "first" }, { effort: "high" }]);
			expect(f.session.messages.at(-1)).toMatchObject({ thinkingLevel: "high" });
		} finally {
			await f.close();
		}
	});

	it("rejects an invalid live choice before mutating an earlier valid selection", async () => {
		const f = await start(false, false, "cold-effort");
		try {
			f.session.setThinkingLevel("xhigh");
			expect(() => f.session.setThinkingLevel("low")).toThrow(/low.*high, xhigh/);
			expect(f.session.thinkingLevel).toBe("xhigh");
			await f.session.prompt("first");
			expect(f.trace().at(-1)).toEqual({ effort: "xhigh" });
		} finally {
			await f.close();
		}
	});

	it("keeps a live-only choice on reconnect without borrowing levels from the catalog", async () => {
		const f = await start(false, false, "cold-effort");
		try {
			await f.session.prompt("/acpx-options thought_level xhigh");
			await f.session.prompt("disconnect");
			await vi.waitFor(() => expect(f.statuses.get("acp-commands")).toBeUndefined());
			await f.session.prompt("after reconnect");
			expect(f.trace().slice(-5)).toEqual([
				{ setup: "session/resume" },
				{ set: "model", type: "id", value: "fixture" },
				{ set: "thought_level", type: "id", value: "xhigh" },
				{ prompt: "after reconnect" },
				{ effort: "xhigh" },
			]);
		} finally {
			await f.close();
		}
	});

	it("does not carry an effort to another model behind the same agent-selected route", async () => {
		const f = await start(false, false, "agent-choice");
		try {
			await f.session.prompt("/acpx-options thought_level high");
			await f.session.prompt("switch");
			await f.session.prompt("next");
			expect(f.trace().filter((frame) => frame.effort)).toEqual([{ effort: "high" }, { effort: "low" }]);
		} finally {
			await f.close();
		}
	});

	it("cycles the live choices without needing a prior ACP command or a fresh catalog", async () => {
		const f = await start(false, false, "live-effort");
		try {
			await f.session.prompt("expand");
			expect(f.session.cycleThinkingLevel()).toBe("high");
			await f.session.prompt("second");
			expect(f.trace().at(-1)).toEqual({ effort: "high" });
			expect(f.session.cycleThinkingLevel()).toBe("xhigh");
			await f.session.prompt("third");
			expect(f.trace().at(-1)).toEqual({ effort: "xhigh" });
		} finally {
			await f.close();
		}
	});

	it("uses the level Pi shows from the first prompt where the donor has none set", async () => {
		const f = await start(false, false, "unset-effort");
		try {
			// Claude starts on "default". Pi showed "high" while the model was asked with "medium".
			await f.session.prompt("first");
			expect(f.session.thinkingLevel).toBe("high");
			expect(f.trace().findLast((frame) => frame.effort)).toEqual({ effort: "high" });
			f.session.setThinkingLevel("low");
			await f.session.prompt("second");
			expect(f.trace().findLast((frame) => frame.effort)).toEqual({ effort: "low" });
			// The donor's own default stays available to someone who asks for it.
			await f.session.prompt("/acpx-options thought_level default");
			await f.session.prompt("third");
			expect(f.trace().findLast((frame) => frame.effort)).toEqual({ effort: "default" });
		} finally {
			await f.close();
		}
	});

	it("does not overwrite a native-only update with the catalog default", async () => {
		const f = await start(false, false, "live-effort");
		try {
			await f.session.prompt("native");
			expect(f.session.nativeThinkingLevel).toBe("native-max");
			await f.session.prompt("after update");
			expect(f.trace().at(-1)).toEqual({ effort: "native-max" });
			await f.session.prompt("/acpx-options thought_level xhigh");
			await f.session.prompt("explicit");
			expect(f.session.nativeThinkingLevel).toBeUndefined();
			expect(f.trace().at(-1)).toEqual({ effort: "xhigh" });
		} finally {
			await f.close();
		}
	});

	it("keeps a native-only choice across turns and refuses a withdrawn choice", async () => {
		const f = await start(false, false, "live-effort");
		try {
			await f.session.prompt("expand");
			await f.session.prompt("/acpx-options thought_level native-max");
			expect(f.notices.at(-1)).toBe("thought_level: native-max");
			await f.session.prompt("second");
			await f.session.prompt("replace");
			await f.session.prompt("do not dispatch");
			expect(f.session.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringMatching(/native-max.*not offered/),
			});
			expect(f.trace().filter((frame) => frame.effort)).toEqual([
				{ effort: "xhigh" },
				{ effort: "native-max" },
				{ effort: "native-max" },
			]);
		} finally {
			await f.close();
		}
	});

	it("does not widen an explicit route allowlist when the peer offers more", async () => {
		const f = await start(true);
		try {
			await f.session.prompt("/acpx-options thought_level medium");
			expect(f.notices.at(-1)).toContain("not offered by this Pi route");
			expect(f.trace()).toHaveLength(2);
		} finally {
			await f.close();
		}
	});

	it("lists setup commands beyond the status, drafts first, dispatches as guest text and honors removals", async () => {
		const f = await start();
		try {
			expect(f.statuses.get("acp-commands")).toContain("(5)");
			await f.session.prompt("/acpx-command");
			expect(f.menus[0]).toHaveLength(5);
			expect(f.menus[0][4]).toMatch(/review.*topic.*Peer review/);
			expect(f.drafts).toEqual(["/acpx-command review "]);
			expect(f.session.messages).toEqual([]);
			await f.session.prompt("/acpx-command review release notes");
			await vi.waitFor(() => expect(getAssistantTexts(f.harness)).toHaveLength(1));
			expect(f.local).not.toHaveBeenCalled();
			await f.session.prompt("/acpx-command compact");
			await vi.waitFor(() => expect(getAssistantTexts(f.harness)).toHaveLength(2));
			expect(f.statuses.get("acp-commands")).toBeUndefined();
			await f.session.prompt("/acpx-command");
			expect(f.notices.at(-1)).toBe("No ACPx slash commands offered");
			await f.session.prompt("/acpx-command compact");
			expect(f.notices.at(-1)).toContain("not offered");
			await f.session.prompt("/acpx-options thought_level high");
			expect(f.notices.at(-1)).toContain("not offered");
			expect(f.trace().slice(2)).toEqual([{ prompt: "/review release notes" }, { prompt: "/compact" }]);
		} finally {
			await f.close();
		}
	});

	it("previews donor sessions without closing them and syncs normalized titles to the active session", async () => {
		const f = await start(false, false, "sessions-c2");
		try {
			await f.session.prompt("seed");
			const messageCount = f.session.messages.length;
			await f.session.prompt("/acpx-sessions");
			expect(f.menus.at(-1)?.[0]).toContain("Archived C2 (archive-c2)");
			expect(f.notices.at(-1)).toBe("[User]\npreview user\n\n[Thought]\npreview thought\n\n[Agent]\npreview answer");
			expect(f.session.messages).toHaveLength(messageCount);
			expect(f.trace().some((frame) => frame.close === "archive-c2")).toBe(false);

			f.session.setSessionName("My Feature");
			await vi.waitFor(() =>
				expect(f.notices.at(-1)).toBe('ACPx agent normalized session title to "NORMALIZED: My Feature"'),
			);
			expect(f.session.sessionManager.getSessionName()).toBe("My Feature");
			expect(f.trace().filter((frame) => frame.title)).toEqual([
				{ title: "My Feature", sessionId: "fixture-options" },
			]);
		} finally {
			await f.close();
		}
	});

	it("binds native /acpx-fork across real session replacement without replaying prior history", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-fork-"));
		const wire = join(dir, "wire");
		const createRuntime: Parameters<typeof createAgentSessionRuntime>[0] = async ({
			cwd,
			agentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				resourceLoaderOptions: {
					extensionFactories: [
						acp,
						(pi) =>
							registerAgent(pi, acpV2, "guest", {
								command: process.execPath,
								args: [peer, wire, "controls", "sessions-c2"],
								cwd: dir,
								start: "prompt",
								modelId: "fixture",
								piTools: [],
							}),
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: dir,
			agentDir: dir,
			sessionManager: SessionManager.create(dir, dir),
		});
		const rebind = async () => {
			const s = runtime.session;
			await s.bindExtensions({
				mode: "rpc",
				uiContext: createTestUiContext(),
				commandContextActions: {
					waitForIdle: () => s.waitForIdle(),
					newSession: (opts) => runtime.newSession(opts),
					fork: async (entryId, opts) => ({ cancelled: (await runtime.fork(entryId, opts)).cancelled }),
					navigateTree: async (id, opts) => ({ cancelled: (await s.navigateTree(id, opts)).cancelled }),
					switchSession: (path, opts) => runtime.switchSession(path, opts),
					reload: () => s.reload(),
				},
			});
		};
		runtime.setRebindSession(rebind);
		await rebind();
		try {
			await runtime.session.setModel(runtime.session.modelRuntime.getModel("ACPx", "guest")!);
			await runtime.session.prompt("seed");
			const originalSessionId = runtime.session.sessionId;
			await runtime.session.prompt("/acpx-fork");
			expect(runtime.session.sessionId).not.toBe(originalSessionId);
			await runtime.session.prompt("fresh");
			const frames = readFileSync(wire, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(frames.filter((f) => f.fork)).toEqual([{ fork: "fixture-options", cwd: dir }]);
			expect(frames.filter((f) => f.setup)).toEqual([
				{ setup: "session/new", sessionId: undefined, replayFrom: undefined },
				{ setup: "session/resume", sessionId: "forked-c2", replayFrom: undefined },
			]);
			expect(frames.filter((f) => f.prompt)).toEqual([{ prompt: "seed" }, { prompt: "fresh" }]);
		} finally {
			await runtime.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
