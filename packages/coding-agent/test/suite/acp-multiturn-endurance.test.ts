import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import acp from "../../src/extensions/acp/index.ts";
import { ACP_SESSION, unseenHistory } from "../../src/extensions/acp/resume.ts";
import roger from "../../src/extensions/roger/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

interface Wire {
	pid: number;
	kind: "new" | "resume" | "prompt" | "loan" | "cancel" | "close";
	turn?: string;
	text?: string;
	value?: string;
	result?: string;
	error?: number;
	loan?: boolean;
	busy?: boolean;
	sessionId?: string;
}

async function endurance() {
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-endurance-"));
	const wire = join(dir, "wire.jsonl");
	const fixture = fileURLToPath(new URL("../fixtures/acp-multiturn-agent.mjs", import.meta.url));
	const command = [process.execPath, fixture, wire];
	const config = { cwd: dir, command, piTools: ["mark"] };
	const starts: string[] = [];
	const release = new Set<() => void>();
	const readWire = (): Wire[] =>
		existsSync(wire)
			? readFileSync(wire, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			: [];
	const parameters = Type.Object({ value: Type.String() });
	const tool: AgentTool<typeof parameters> = {
		name: "mark",
		label: "Mark",
		description: "Return the fixture value",
		parameters,
		async execute(_id, { value }, signal) {
			starts.push(value);
			if (value === "parallel/a") await new Promise((resolve) => setTimeout(resolve, 30));
			if (value === "cancel-waiter/a") {
				// Do not free the slot until the queued cancellation has reached the peer.
				await vi.waitFor(() => expect(readWire().some((frame) => frame.value === "cancel-waiter/b")).toBe(true));
			}
			if (value === "abort-queued/a" || value.endsWith("-abort/hold")) {
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else {
						release.add(resolve);
						signal?.addEventListener(
							"abort",
							() => {
								release.delete(resolve);
								resolve();
							},
							{ once: true },
						);
					}
				});
			}
			return { content: [{ type: "text", text: `tool-result:${value}` }], details: undefined };
		},
	};
	const errors = vi.fn();
	const register = (pi: ExtensionAPI, id: string, name: string) =>
		pi.registerVirtualModel({
			provider: "endurance",
			id,
			name,
			route: () => {
				throw new Error("Fixture registry-only model should not route");
			},
		});
	const catalog = (pi: ExtensionAPI) =>
		roger({
			...pi,
			exec: async () => ({
				code: 0,
				stderr: "",
				killed: false,
				truncated: false,
				stdout: JSON.stringify({
					version: 1,
					models: [
						{
							key: "retired/model",
							target: "retired",
							harness: "retired",
							harness_label: "Retired Roger",
							acp_version: 2,
							model_id: "model",
							display_name: "Retired Roger model",
							transport: "local",
						},
					],
				}),
			}),
		});
	let harness: Harness | undefined;
	async function setup(manager: SessionManager) {
		vi.stubEnv("PI_ACP_X_AGENTS", JSON.stringify({ endurance: config, retired: config }));
		let result = await createTestExtensionsResult(
			[
				acp,
				catalog,
				(pi) => {
					register(pi, "retired", "Retired model");
					register(pi, "replaced", "Old model");
				},
			],
			dir,
		);
		const resourceLoader = {
			...createTestResourceLoader(),
			getExtensions: () => result,
			async reload() {
				vi.stubEnv("PI_ACP_X_AGENTS", JSON.stringify({ endurance: config }));
				result = await createTestExtensionsResult([acp], dir);
			},
		};
		harness = await createHarness({
			resourceLoader,
			sessionManager: manager,
			tools: [tool],
			initialActiveToolNames: ["mark"],
			settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 10 } },
		});
		await harness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext(), onError: errors });
		await select();
	}
	async function select() {
		const session = harness!.session;
		await session.setModel(session.modelRuntime.getModel("ACPx", "endurance")!);
	}
	async function shutdown() {
		if (!harness) return;
		for (const resolve of release) resolve();
		release.clear();
		await harness.session.abort();
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		harness = undefined;
	}
	await setup(SessionManager.create(dir, dir));
	return {
		get h() {
			return harness!;
		},
		starts,
		readWire,
		async turn(text: string) {
			await harness!.session.prompt(text);
			expect(harness!.session.messages.at(-1)).toMatchObject({
				stopReason: "stop",
				content: [{ type: "text", text: `ok:${text}` }],
			});
		},
		async abort(text: string, activeLoan: string) {
			const run = harness!.session.prompt(text);
			await vi.waitFor(() => expect(starts).toContain(activeLoan));
			const start = performance.now();
			await harness!.session.abort();
			await run;
			const elapsed = performance.now() - start;
			expect(harness!.session.messages.at(-1)).toMatchObject({ stopReason: "aborted", errorMessage: "Cancelled" });
			const saved = harness!.sessionManager
				.getBranch()
				.findLast((entry) => entry.type === "custom" && entry.customType === ACP_SESSION);
			expect(saved).toMatchObject({
				data: { remote: readWire().find((frame) => frame.kind === "prompt")?.sessionId },
			});
			return elapsed;
		},
		async reload() {
			const session = harness!.session;
			const runtime = session.modelRuntime;
			expect(runtime.getModel("endurance", "retired")?.name).toBe("Retired model");
			// A replacement may already own the same key when the old runtime is invalidated.
			runtime.registerVirtualModel({
				provider: "endurance",
				id: "replaced",
				name: "Replacement",
				route: () => {
					throw new Error("not selected");
				},
			});
			await session.reload();
			expect(runtime.getModel("endurance", "replaced")?.name).toBe("Replacement");
			for (const [provider, id] of [
				["endurance", "retired"],
				["ACPx", "retired"],
				["acpx", "retired"],
				["acp", "retired"],
				["ACPx", "retired/model"],
				["acpx", "retired/model"],
				["roger", "retired/model"],
				["ACP2", "retired/model"],
			]) {
				expect(runtime.getModel(provider, id), `${provider}/${id}`).toBeUndefined();
			}
			expect(errors).not.toHaveBeenCalled();
			await select();
		},
		async reopen() {
			const path = harness!.sessionManager.getSessionFile()!;
			await shutdown();
			await setup(SessionManager.open(path));
		},
		async close() {
			await shutdown();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

it("keeps the local loan linked and discards terminal report fields when the peer reuses an ID", async () => {
	const f = await endurance();
	try {
		await f.turn("reuse-old");
		const offset = f.h.events.length;
		await f.turn("reuse-new");
		const events = f.h.events.slice(offset);
		const observations = events.flatMap((event) =>
			event.type === "message_update" && event.assistantMessageEvent.type === "observed_tools"
				? [event.assistantMessageEvent.tool]
				: [],
		);
		expect(observations.length).toBeGreaterThan(0);
		expect(observations.every((tool) => tool.output === undefined)).toBe(true);
		const local = events.flatMap((event) =>
			event.type === "tool_execution_start" && !event.observation ? [event.toolCallId] : [],
		);
		expect(local).toHaveLength(1);
		expect(observations.at(-1)?.localCallId).toBe(local[0]);
	} finally {
		await f.close();
	}
});

it("retires direct, Roger and generic virtual models on reload without removing a replacement registration", async () => {
	const f = await endurance();
	try {
		await f.reload();
	} finally {
		await f.close();
	}
});

it("does not project aborted, failed or crashed tool turns into a subsequent ACP handoff", () => {
	const manager = SessionManager.inMemory();
	const assistant = (text: string, stopReason: "toolUse" | "aborted" | "error" | "stop") =>
		manager.appendMessage({ ...fauxAssistantMessage(text), stopReason });
	for (const kind of ["aborted", "error", "crashed", "stop"] as const) {
		manager.appendMessage({ role: "user", content: `user-${kind}`, timestamp: Date.now() });
		manager.appendCustomEntry(ACP_SESSION, null);
		assistant(`tool-use-${kind}`, "toolUse");
		manager.appendMessage({
			role: "toolResult",
			toolCallId: kind,
			toolName: "mark",
			content: [{ type: "text", text: `tool-result-${kind}` }],
			isError: false,
			timestamp: Date.now(),
		});
		if (kind !== "crashed") assistant(`terminal-${kind}`, kind);
	}
	assistant("orphan reply", "stop");
	manager.appendMessage({ role: "user", content: "unfinished", timestamp: Date.now() });
	assistant("unfinished tool use", "toolUse");
	const text = unseenHistory(manager);
	expect(text).not.toMatch(/aborted|error|crashed|orphan|unfinished/);
	for (const prefix of ["user", "tool-use", "tool-result", "terminal"]) expect(text).toContain(`${prefix}-stop`);
});

it("replays compaction only if it covers completed turns the remote has not seen", () => {
	const manager = SessionManager.inMemory();
	const watermark = manager.appendCustomEntry(ACP_SESSION, { remote: "served" });
	manager.appendCompaction("already known", null, 100);
	expect(unseenHistory(manager, watermark)).toBe("");
	manager.appendMessage({ role: "user", content: "native input", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("native reply"));
	manager.appendCompaction("new native summary", null, 200);
	expect(unseenHistory(manager, watermark)).toContain("new native summary");
	expect(unseenHistory(manager, "off-branch")).toContain("new native summary");
});

it("falls back to a disposable summary process for a single-session host", async () => {
	const f = await endurance();
	try {
		await f.turn("before-summary-a");
		await f.turn("before-summary-b");
		expect((await f.h.session.compact()).summary).toBe("ENDURANCE-SUMMARY");
		await f.turn("after-summary");
		const [main, refused, summary] = f.readWire().filter((frame) => frame.kind === "new");
		expect(refused).toMatchObject({ pid: main.pid, busy: true, loan: false });
		expect(summary).toMatchObject({ busy: false, loan: false });
		expect(summary.pid).not.toBe(main.pid);
		expect(f.readWire().find((frame) => frame.kind === "close")).toMatchObject({ pid: summary.pid });
		await vi.waitFor(() => expect(() => process.kill(summary.pid, 0)).toThrow(/ESRCH/));
		expect(f.readWire().at(-1)).toMatchObject({ pid: main.pid, text: "after-summary" });
	} finally {
		await f.close();
	}
});

it("resumes immediately after a wedged cancellation, from the aborted turn's checkpoint", async () => {
	const f = await endurance();
	try {
		await f.turn("seed");
		expect(await f.abort("wedged-abort", "wedged-abort/hold")).toBeGreaterThanOrEqual(4900);
		await f.turn("recovered");
		const wire = f.readWire();
		const first = wire.find((frame) => frame.kind === "prompt")!;
		const resume = wire.find((frame) => frame.kind === "resume");
		expect(resume).toMatchObject({ sessionId: first.sessionId });
		expect(resume?.pid).not.toBe(first.pid);
		await vi.waitFor(() => expect(() => process.kill(first.pid, 0)).toThrow(/ESRCH/));
		expect(wire.at(-1)).toMatchObject({ pid: resume?.pid, sessionId: first.sessionId, text: "recovered" });
	} finally {
		await f.close();
	}
}, 15_000);

it("keeps one conversation through 12 turns, parallel loans, cancellation, compaction, reload and reopen", async () => {
	const f = await endurance();
	try {
		await f.turn("reuse-old");
		await f.turn("reuse-new");
		await f.turn("parallel");
		await f.turn("cancel-waiter");
		expect(f.starts, JSON.stringify(f.readWire().filter((frame) => frame.kind === "loan"))).toEqual([
			"reuse-old/old",
			"reuse-new/new",
			"parallel/a",
			"parallel/b",
			"parallel/c",
			"cancel-waiter/a",
			"cancel-waiter/c",
		]);
		const loans = f.readWire().filter((frame) => frame.kind === "loan");
		expect(loans.filter((frame) => frame.error !== undefined)).toMatchObject([
			{ value: "cancel-waiter/b", error: -32800 },
		]);
		expect(await f.abort("abort-queued", "abort-queued/a")).toBeLessThan(4900);
		await f.turn("recover-fast");
		expect((await f.h.session.compact()).summary).toBe("ENDURANCE-SUMMARY");
		await f.turn("after-compact");
		await f.abort("wedged-abort", "wedged-abort/hold");
		await f.turn("recover-wedged");
		await f.reload();
		await f.turn("after-reload");
		await f.turn("before-reopen");
		await f.reopen();
		await f.turn("reopened");
		const wire = f.readWire();
		const prompts = wire.filter((frame) => frame.kind === "prompt");
		const main = prompts.filter((frame) => frame.sessionId === prompts[0].sessionId);
		expect(main).toHaveLength(12);
		expect(main[6].text).toBe("after-compact");
		expect(main[8].text).toBe("recover-wedged");
		expect(main[11].text).toBe("reopened");
		expect(wire.filter((frame) => frame.kind === "resume")).toHaveLength(3);
		expect(f.starts).not.toContain("abort-queued/b");
		expect(f.starts).not.toContain("abort-queued/c");
		expect(
			wire.filter(
				(frame) => frame.kind === "loan" && frame.value?.startsWith("abort-queued/") && frame.error === -32800,
			),
		).toHaveLength(3);
		expect(wire.some((frame) => frame.error === -32004)).toBe(false);
	} finally {
		await f.close();
	}
}, 20_000);
