import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { registerAgent } from "../../src/extensions/acp/index.ts";
import { acpV1 } from "../../src/extensions/acp/v1.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness, createTestUiContext, getAssistantTexts, type Harness } from "./harness.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-cancel-agent.mjs", import.meta.url));

describe.each([acpV1, acpV2])("$name cancellation and usage progress", (family) => {
	let dir: string;
	let first: Harness | undefined;
	let file: string | undefined;
	const working: (string | undefined)[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-acp-cancel-"));
		file = undefined;
		working.length = 0;
	});

	async function shutdown() {
		const old = first;
		if (!old) return;
		first = undefined;
		await old.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		file = old.sessionManager.getSessionFile();
		old.cleanup();
	}

	afterEach(async () => {
		await shutdown();
		rmSync(dir, { recursive: true, force: true });
	});

	async function start(ui: Partial<ExtensionUIContext> = {}) {
		const sessionManager = file ? SessionManager.open(file) : SessionManager.create(dir, join(dir, "sessions"));
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(pi) => {
					registerAgent(pi, family, "worker", { command: process.execPath, args: [peer, dir], cwd: dir });
				},
			],
		});
		first = harness;
		const { session } = harness;
		await session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				setWorkingMessage: (text) => working.push(text),
				...ui,
			}),
		});
		await session.setModel(session.modelRuntime.getModel(family.provider, "worker")!);
		return harness;
	}

	function wire(method: string) {
		return readFileSync(join(dir, "wire"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((frame) => frame.method === method);
	}

	async function waitForTurn(harness: Harness, input: string) {
		const previous = harness.eventsOfType("message_update").length;
		const done = harness.session.prompt(input);
		await vi.waitFor(() =>
			expect(
				harness
					.eventsOfType("message_update")
					.slice(previous)
					.some(
						(event) =>
							event.assistantMessageEvent.type === "text_delta" &&
							event.assistantMessageEvent.delta === "waiting",
					),
			).toBe(true),
		);
		return { done };
	}

	async function abort(harness: Harness, input = "wait") {
		const { done } = await waitForTurn(harness, input);
		await harness.session.abort();
		await done;
		expect(harness.session.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
	}

	it.each(["wait", "wait for end"])("keeps the same peer after a clean abort (%s)", async (input) => {
		const harness = await start();
		await abort(harness, input);
		await harness.session.prompt("next");
		const prompts = wire("session/prompt");
		expect(wire("initialize")).toHaveLength(1);
		expect(wire("session/new")).toHaveLength(1);
		expect(wire("session/close")).toHaveLength(0);
		expect(wire("session/cancel")).toHaveLength(1);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toMatchObject({
			pid: prompts[0].pid,
			params: {
				sessionId: prompts[0].params.sessionId,
				prompt: [{ type: "text", text: "next" }],
			},
		});
		expect(getAssistantTexts(harness)).toEqual(["waiting", "answer: next"]);
	});

	it.each(["wait", "wait for timeout"])(
		"reopens the checkpoint on a new peer after cancellation (%s)",
		async (input) => {
			const harness = await start();
			await abort(harness, input);
			if (input === "wait for timeout") {
				// The peer never answers session/cancel in this mode; the checkpoint cannot depend on a late reply.
				expect(harness.session.messages.at(-1)).toMatchObject({
					errorMessage: "Cancelled",
				});
			}
			expect(wire("session/close")).toHaveLength(0);
			await shutdown();
			const next = await start();
			await next.session.prompt("next");
			const [cancelled, resumed] = wire("session/prompt");
			expect(wire("session/new")).toHaveLength(1);
			expect(wire("session/resume")).toMatchObject([{ params: { sessionId: cancelled.params.sessionId } }]);
			expect(resumed.pid).not.toBe(cancelled.pid);
			expect(resumed.params.prompt).toEqual([{ type: "text", text: "next" }]);
		},
	);

	it("does not checkpoint or close after a cancellation error", async () => {
		const harness = await start();
		await harness.session.prompt("before");
		await abort(harness, "wait for error");
		expect(wire("session/close")).toHaveLength(0);
		await shutdown();
		await (await start()).session.prompt("after");
		expect(wire("session/close").length).toBeGreaterThanOrEqual(1);
		expect(wire("session/new")).toHaveLength(2);
		expect(wire("session/resume")).toHaveLength(0);
		const prompts = wire("session/prompt");
		expect(prompts[2].params.sessionId).not.toBe(prompts[1].params.sessionId);
	});

	it("resumes on a fresh peer when the next prompt follows a cancellation timeout", async () => {
		const harness = await start();
		await abort(harness, "wait for timeout");
		await harness.session.prompt("next");
		const prompts = wire("session/prompt");
		expect(prompts).toHaveLength(2);
		const [cancelled, next] = prompts;
		expect(next.pid).not.toBe(cancelled.pid);
		expect(next.params).toMatchObject({
			sessionId: cancelled.params.sessionId,
			prompt: [{ type: "text", text: "next" }],
		});
		expect(wire("session/resume")).toHaveLength(1);
		expect(wire("session/close")).toHaveLength(0);
	});

	it("reuses the live session when a slow cancellation settles before the deadline", async () => {
		const harness = await start();
		await abort(harness, "wait for late stop");
		expect(harness.session.messages.at(-1)).toMatchObject({ errorMessage: "Cancelled" });
		await vi.waitFor(() => expect(existsSync(join(dir, "settled"))).toBe(true));
		await harness.session.prompt("next");
		const [late, next] = wire("session/prompt");
		expect(next).toMatchObject({ pid: late.pid, params: { sessionId: late.params.sessionId } });
		expect(wire("session/close")).toHaveLength(0);
	});

	it("shows context token usage before the peer finishes, without transcript content", async () => {
		const harness = await start();
		try {
			expect(working).toHaveLength(0);
			const { done } = await waitForTurn(harness, "usage");
			try {
				if (family === acpV2)
					expect(harness.session.getContextUsage()).toEqual({ tokens: 125, contextWindow: 1000, percent: 12.5 });
				expect(working).toEqual(["ACP · context 20 / 1,000 tokens", "ACP · context 125 / 1,000 tokens"]);
				expect(harness.session.isStreaming).toBe(true);
			} finally {
				await harness.session.abort();
				await done;
			}
			expect(working.at(-1)).toBeUndefined();
			expect(getAssistantTexts(harness)).toEqual(["waiting"]);
		} finally {
			await harness.session.abort();
		}
	});

	if (family === acpV2) {
		it("retains omitted ACP2 usage fields across turns and clears explicit null", async () => {
			const harness = await start();
			await abort(harness, "usage");
			await abort(harness, "usage next");
			await abort(harness, "usage clear");
			expect(working.filter(Boolean)).toEqual([
				"ACP · context 20 / 1,000 tokens",
				"ACP · context 125 / 1,000 tokens",
				"ACP · context 200 / 1,000 tokens",
				"ACP · context 200 tokens",
			]);
		});
	} else {
		it("settles an ACP1 form on local cancellation without tearing down the session", async () => {
			const opened = Promise.withResolvers<void>();
			const harness = await start({
				select: async (_title, _options, opts) =>
					new Promise<undefined>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
						opened.resolve();
					}),
			});
			const turn = harness.session.prompt("wait for input");
			await opened.promise;
			await harness.session.abort();
			await turn;
			await harness.session.prompt("next");
			expect(wire("session/new")).toHaveLength(1);
			expect(wire("session/close")).toHaveLength(0);
		});
	}
});
