import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { isInsertedUserInput } from "../../src/core/messages.ts";
import { createTool } from "../../src/core/tools/index.ts";
import { AcpConnection } from "../../src/extensions/acp/connection.ts";
import acp from "../../src/extensions/acp/index.ts";
import { PiToolLoan } from "../../src/extensions/acp/pi-tools.ts";
import { compactionLimits } from "../../src/extensions/acp/v2.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { BACKGROUND_BASH_TEXT, createLoanFixture as fixture } from "./acp-loan-fixture.ts";
import { createHarness, getAssistantTexts, getToolResult } from "./harness.ts";

/** The result of the latest lent codemode script, as the ACP peer received it. */
const lastScript = (wire: Record<string, unknown>[]) => wire.filter((entry) => "returned" in entry).at(-1);

describe.skipIf(process.platform === "win32")("local Roger ACP2 Pi tool lending", () => {
	it("runs only the active scoped loan through the same Pi tool hooks and one ACP prompt per turn", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			await f.harness.session.prompt("veto");
			const wire = f.readWire();
			expect(wire).toContainEqual({ setup: true, loan: true });
			expect(wire.filter((entry) => entry.prompt)).toEqual([{ prompt: "allow" }, { prompt: "veto" }]);
			expect(wire).toContainEqual({ inventory: ["write"], hasWriteParameters: true, toolsCapability: true });
			expect(wire).toContainEqual({ unrelated: { outcome: "cancelled" } });
			expect(wire).toContainEqual({ lazy: { outcome: "cancelled" } });
			expect(wire).toContainEqual({ wrongSession: { outcome: "cancelled" } });
			expect(wire).toContainEqual({ approval: { outcome: "selected", optionId: "allow" } });
			expect(wire).toContainEqual({ unlistedRejected: true });
			expect(wire).toContainEqual({ unlistedError: expect.objectContaining({ code: -32602 }) });
			expect(wire).toContainEqual({ invalidRejected: true });
			expect(wire).toContainEqual({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([{ type: "text", text: "Pi result hook" }]),
				}),
			});
			expect(wire).toContainEqual({
				returned: expect.objectContaining({ isError: true, content: [{ type: "text", text: "Pi policy veto" }] }),
			});
			expect(getToolResult(f.harness, "write").isError).toBe(true);
			expect(f.hook.mock.calls).toEqual([["write"], ["write"]]);
			expect(readFileSync(join(f.dir, "allow.txt"), "utf8")).toBe("from Pi");
			expect(existsSync(join(f.dir, "veto.txt"))).toBe(false);
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["Pi accepted", "Pi veto"]);
		} finally {
			await f.close();
		}
	});

	it.each(["first", "second"])(
		"continues a steered %s loan without replaying the image or instruction",
		async (call) => {
			vi.stubEnv("PI_ACP_LOAN_STEERING", call);
			const f = await fixture({ loan: true, thinking: true });
			const { session } = f.harness;
			const image = {
				type: "image" as const,
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
			};
			let pending: Promise<void> | undefined;
			try {
				await f.select();
				session.setThinkingLevel("medium");
				pending = session.prompt("thinking", { images: [image] });
				await f.entered;
				expect(await session.steer("change course")).toBe("handled");
				expect(f.readWire()).toContainEqual({ steer: "change course", target: "input-1" });
				session.setThinkingLevel("high");
				f.releasePolicy();
				await pending;
				expect(session.messages.at(-1)).toMatchObject({ thinkingLevel: "medium", stopReason: "stop" });
				expect(session.messages.filter(isInsertedUserInput)).toHaveLength(1);
				expect(f.readWire().filter((entry) => entry.returned)).toEqual([
					{ returned: expect.objectContaining({ isError: false }) },
				]);
				await session.prompt("allow");
				expect(f.readWire().filter((entry) => entry.thought || entry.prompt || entry.steer)).toEqual([
					{ thought: "medium" },
					{ prompt: "thinking", blocks: [{ type: "text", text: "thinking" }, image] },
					{ steer: "change course", target: "input-1" },
					{ thought: "high" },
					{ prompt: "allow" },
				]);
				expect(session.messages.at(-1)).toMatchObject({ thinkingLevel: "high", stopReason: "stop" });
			} finally {
				f.releasePolicy();
				try {
					await pending;
				} finally {
					await f.close();
				}
			}
		},
	);

	it("steers a turn started by a visible custom message such as a background job result", async () => {
		vi.stubEnv("PI_ACP_LOAN_STEERING", "first");
		const f = await fixture({ loan: true });
		const { session } = f.harness;
		let pending: Promise<void> | undefined;
		try {
			await f.select();
			pending = session.sendCustomMessage(
				{
					customType: "bash.background-result",
					content: "thinking",
					display: true,
				},
				{ triggerTurn: true },
			);
			await f.entered;
			expect(await session.steer("steer-custom-turn")).toBe("handled");
			expect(f.readWire()).toContainEqual({ steer: "steer-custom-turn", target: "input-1" });
			f.releasePolicy();
			await pending;
			expect(session.messages.filter(isInsertedUserInput)).toHaveLength(1);
		} finally {
			f.releasePolicy();
			try {
				await pending;
			} finally {
				await f.close();
			}
		}
	});

	it("marks a real background bash handoff without mistaking the same plaintext for a handoff", async () => {
		const f = await fixture({ loan: true, backgroundBash: true, piTools: ["bash"], active: ["bash"] });
		try {
			await f.select();
			await f.harness.session.prompt("background-job");
			await f.harness.session.prompt("stdout-only");
			const content = [{ type: "text", text: BACKGROUND_BASH_TEXT }];
			expect(f.readWire().filter((entry) => entry.bash)).toEqual([
				{
					bash: "background-job",
					reply: {
						resultType: "complete",
						isError: false,
						content,
						_meta: { "roger/backgroundJob": { id: "bg-1234abcd", delivery: "follow_up" } },
					},
				},
				{ bash: "stdout-only", reply: { resultType: "complete", isError: false, content } },
			]);
			expect(getToolResult(f.harness, "bash").content).toEqual(content);
		} finally {
			await f.close();
		}
	});

	it("aborts a parked loan and its policy before it writes, without resending the prompt", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			const prompt = f.harness.session.prompt("cancel");
			await f.entered;
			await f.harness.session.abort();
			await prompt;
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ cancel: true }));
			expect(f.readWire().filter((entry) => entry.prompt)).toEqual([{ prompt: "cancel" }]);
			expect(existsSync(join(f.dir, "cancel.txt"))).toBe(false);
		} finally {
			await f.close();
		}
	});

	it("keeps a steer queued during a parked lent call until the donor idles, then sends it as the next prompt", async () => {
		const f = await fixture({ loan: true });
		const { session } = f.harness;
		try {
			await f.select();
			const prompt = session.prompt("thinking");
			await f.entered;
			await session.steer("steer-during-loan");
			f.releasePolicy();
			await prompt;

			// The lent calls settle and the donor's first turn ends; nothing fails. (The fixture's
			// deliberate invalid call adds one tool boundary per turn.)
			expect(session.messages.filter((m) => m.role === "assistant").map((m) => m.stopReason)).toEqual([
				"toolUse",
				"toolUse",
				"stop",
				"toolUse",
				"toolUse",
				"stop",
			]);
			expect(f.readWire()).toContainEqual({ returned: expect.objectContaining({ isError: false }) });
			// The steer is the donor's next prompt, in order, once.
			expect(f.readWire().filter((entry) => entry.prompt)).toEqual([
				{ prompt: "thinking" },
				{ prompt: "steer-during-loan" },
			]);
			// It lands in the transcript after the donor's first turn, not between a tool call and its continuation.
			const boundary = ["assistant", "toolResult"];
			expect(session.messages.map((m) => m.role)).toEqual([
				"system",
				"user",
				...boundary,
				...boundary,
				"assistant",
				"user",
				...boundary,
				...boundary,
				"assistant",
			]);
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["Pi accepted", "Pi accepted"]);
		} finally {
			f.releasePolicy();
			await f.close();
		}
	});

	it.each([
		{ input: "remote-cancel", sessionCancels: 0, localAbort: false },
		{ input: "cancel-withdraw", sessionCancels: 1, localAbort: true },
	])("settles a parked write once on $input and reuses the session", async ({ input, sessionCancels, localAbort }) => {
		const f = await fixture({ loan: true });
		let prompt: Promise<void> | undefined;
		let aborting: Promise<void> | undefined;
		try {
			await f.select();
			prompt = f.harness.session.prompt(input);
			await f.entered;
			if (localAbort) aborting = f.harness.session.abort();
			else writeFileSync(join(f.dir, "cancel-parked-call"), "");
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ remoteCancelReply: -32800 }));
			f.releasePolicy();
			await aborting;
			await prompt;
			expect(existsSync(join(f.dir, `${input}.txt`))).toBe(false);
			expect(f.policyAborted).toHaveBeenCalledTimes(1);
			expect(f.harness.session.messages.at(-1)).toMatchObject({ stopReason: "aborted", errorMessage: "Cancelled" });

			await f.harness.session.prompt("allow");
			const wire = f.readWire();
			expect(wire.filter((entry) => entry.cancel)).toHaveLength(sessionCancels);
			expect(wire.filter((entry) => "remoteCancelReply" in entry)).toEqual([{ remoteCancelReply: -32800 }]);
			expect(wire.filter((entry) => entry.setup)).toHaveLength(1);
			expect(wire.filter((entry) => entry.prompt)).toEqual([{ prompt: input }, { prompt: "allow" }]);
			expect(f.hook.mock.calls).toEqual([["write"], ["write"]]);
			expect(readFileSync(join(f.dir, "allow.txt"), "utf8")).toBe("from Pi");
		} finally {
			f.releasePolicy();
			try {
				await prompt;
			} finally {
				await f.close();
			}
		}
	});

	it.each(["tui", "rpc"] as const)("reviews exact native calls in %s without executing a Pi tool", async (mode) => {
		const f = await fixture({ loan: true, piTools: [], native: true });
		try {
			const select = vi
				.fn<ExtensionUIContext["select"]>(async (_title, options) =>
					options.includes("Next page") ? "Next page" : options.find((c) => c.startsWith("reject_once:")),
				)
				.mockImplementationOnce(async (_, choices) => choices.find((c) => c.startsWith("allow_once:")));
			await f.select({ select }, mode);
			await f.harness.session.prompt("native-review");
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ nativeIdle: { outcome: "cancelled" } }));
			expect(f.readWire()).toContainEqual({ wrongReview: { outcome: "cancelled" } });
			expect(f.readWire()).toContainEqual({
				nativeDecisions: [
					{ outcome: "selected", optionId: "guest-once" },
					{ outcome: "selected", optionId: "guest-deny" },
				],
			});
			const [title, options, dialog] = select.mock.calls[0]!;
			const pages = select.mock.calls.slice(1);
			expect(title).toContain("write_file");
			expect(title).toContain(JSON.stringify({ Path: "native.txt", Content: "line one\nline two" }));
			expect(title).toContain("Untrusted guest title");
			expect(options).toEqual([
				"Cancel",
				'allow_always: "Grant all" ["guest-grant-all"]',
				'allow_once: "Guest allow label" ["guest-once"]',
				'reject_once: "Guest reject label" ["guest-deny"]',
			]);
			expect(dialog?.blockedKind).toBe("permission");
			expect(pages.length).toBeGreaterThan(1);
			for (const [, choices] of pages.slice(0, -1))
				expect(choices).toEqual(expect.not.arrayContaining([expect.stringMatching(/^allow/)]));
			expect(pages.at(-1)?.[1]).toEqual([...options, "Previous page"]);
			const args = pages.map(([page]) => page.slice(page.indexOf("\n") + 1)).join("");
			expect(args).not.toContain("\u001b");
			expect(args).not.toContain("\u202e");
			expect(JSON.parse(args).subject.toolCall.rawInput).toEqual({
				Path: "other.txt",
				Content: `${"abc ".repeat(400)}\u001b[2J\u202eend`,
			});
			expect(f.hook).not.toHaveBeenCalled();
			expect(f.readWire()).toContainEqual({ setup: true, loan: false });
		} finally {
			await f.close();
		}
	});

	it("lends tools and reviews native calls on a remote ACP2 route like a local one", async () => {
		const f = await fixture({ loan: true, remote: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			expect(f.readWire()).toContainEqual({ setup: true, loan: true });
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["Pi accepted"]);
			expect(readFileSync(join(f.dir, "allow.txt"), "utf8")).toBe("from Pi");
		} finally {
			await f.close();
		}
		const native = await fixture({ loan: true, piTools: [], native: true, remote: true });
		try {
			const select = vi
				.fn<ExtensionUIContext["select"]>()
				.mockImplementationOnce(async (_, choices) => choices.find((c) => c.startsWith("allow_once:")))
				.mockImplementation(async (_, choices) =>
					choices.includes("Next page") ? "Next page" : choices.find((c) => c.startsWith("reject_once:")),
				);
			await native.select({ select });
			await native.harness.session.prompt("native-review");
			await vi.waitFor(() =>
				expect(native.readWire()).toContainEqual({
					nativeDecisions: [
						{ outcome: "selected", optionId: "guest-once" },
						{ outcome: "selected", optionId: "guest-deny" },
					],
				}),
			);
		} finally {
			await native.close();
		}
	});

	it.each([
		{ native: true, remote: false, hasUI: false },
		{ native: false, remote: false, hasUI: true },
	])("needs a UI but no route opt-in for permission review (%j)", async ({ hasUI, ...route }) => {
		const f = await fixture({ loan: false, ...route });
		try {
			const select = vi.fn<ExtensionUIContext["select"]>().mockResolvedValue("Allow once");
			await f.select(hasUI ? { select } : false);
			await f.harness.session.prompt("native-ineligible");
			expect(f.readWire()).toContainEqual({ nativeCancelled: "cancelled" });
			expect(select).toHaveBeenCalledTimes(hasUI ? 1 : 0);
		} finally {
			await f.close();
		}
	});

	it.each([
		{ compact: "completed", summary: "DONOR SUMMARY", asked: true, notice: /58,951 to 43,851 tokens/ },
		// Codex and others give no summary. Pi keeps its whole copy and says what the donor did.
		{ compact: "bare", summary: "no summary", asked: true, notice: /58,951 to 43,851 tokens/ },
		{ compact: "unreported", summary: "no summary", asked: true, notice: /58,951 to 43,851 tokens/ },
		{ compact: "failed", summary: undefined, asked: true, notice: /not enough to compact/ },
		{ compact: "later", summary: "no summary", asked: true, notice: /58,951 to 43,851 tokens/ },
		// agy reports nothing, and its size falls only with the next prompt.
		{ compact: "silent", summary: "did not say", asked: true, notice: /did not say whether it compacted/ },
		{ compact: "absent", summary: "host summary", asked: false, notice: /no compact command/ },
	] as const)("compacts the donor with the host: $compact", async ({ compact, summary, asked, notice }) => {
		const f = await fixture({ loan: true, compact });
		const { session } = f.harness;
		const notify = vi.fn();
		try {
			await f.select({ notify });
			await session.prompt("plain one");
			await session.prompt("plain two");
			const hostSummary = vi
				.spyOn(AcpConnection, "summarize")
				.mockImplementation(async (_live, _family, _target, _prompt, response) => {
					response.write("s", "text", "host summary", "append");
					response.finish("end_turn");
				});
			const result = await session.compact("Keep the release name").catch((error: Error) => error);
			if (summary) expect(result).toMatchObject({ summary: expect.stringContaining(summary) });
			else expect(result).toBeInstanceOf(Error);
			// One summary, not two: the host writes its own only where the donor gave none.
			expect(hostSummary).toHaveBeenCalledTimes(summary === "host summary" ? 1 : 0);
			const prompts = f.readWire().flatMap((entry) => entry.prompt ?? []);
			// agy runs any text after /compact as the next task, and declares no input for it.
			const command = compact === "bare" ? "/compact" : "/compact Keep the release name";
			expect(prompts.slice(2)).toEqual(asked ? [command] : []);
			if (compact === "bare") expect(notify.mock.calls.flat().join()).toMatch(/takes no instructions/);
			const said = notify.mock.calls.map(([message]) => message).join("\n");
			expect(said).toMatch(notice);
			const kept = session.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
			expect(kept.some((text) => text.includes("plain one"))).toBe(!/DONOR|host/.test(summary ?? ""));
			expect(session.messages.some((m) => m.role === "compactionSummary")).toBe(!!summary);
			// The same donor session goes on, without the old conversation sent again.
			await session.prompt("plain three");
			expect(f.readWire().filter((entry) => entry.setup)).toHaveLength(1);
			expect(f.readWire().findLast((entry) => entry.prompt)).toEqual({ prompt: "plain three" });
		} finally {
			await f.close();
		}
	});

	it("keeps a prompt until a donor that compacts after its turn is ready, also after the person cancelled", async () => {
		const f = await fixture({ loan: true, compact: "later" });
		const { session } = f.harness;
		try {
			await f.select();
			await session.prompt("plain one");
			const compacting = session.compact().catch((error: Error) => error);
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ prompt: "/compact" }));
			await new Promise((resolve) => setTimeout(resolve, 100));
			session.abortCompaction();
			expect(await compacting).toBeInstanceOf(Error);
			for (const text of ["plain two", "plain three", "plain four"]) await session.prompt(text);
			expect(f.readWire().filter((entry) => entry.refused)).toEqual([]);
			expect(f.readWire().flatMap((entry) => entry.prompt ?? [])).toEqual([
				"plain one",
				"/compact",
				"plain two",
				"plain three",
				"plain four",
			]);
			// What the donor says about its compaction is no part of the next answer.
			expect(getAssistantTexts(f.harness)).toEqual(
				["one", "two", "three", "four"].map((n) => `answer to plain ${n}`),
			);
			// It was told that the person stopped it.
			expect(f.readWire().filter((entry) => entry.cancel)).toHaveLength(1);
		} finally {
			await f.close();
		}
	});

	it("goes on, and says so, when a donor never reports the end of its compaction", async () => {
		const f = await fixture({ loan: true, compact: "endless" });
		const { session } = f.harness;
		const notify = vi.fn();
		const { silenceMs } = compactionLimits;
		compactionLimits.silenceMs = 200;
		try {
			await f.select({ notify });
			await session.prompt("plain one");
			expect(await session.compact().catch((error: Error) => error)).toBeInstanceOf(Error);
			expect(notify.mock.calls.flat().join("\n")).toMatch(/has not reported the end of its compaction/);
			await session.prompt("plain two");
			expect(getAssistantTexts(f.harness)).toEqual(["answer to plain one", "answer to plain two"]);
		} finally {
			compactionLimits.silenceMs = silenceMs;
			await f.close();
		}
	});

	it("compacts a donor whose context is large while Pi's own copy is small", async () => {
		const f = await fixture({ loan: true, compact: "completed", keepRecentTokens: 20000 });
		const { session } = f.harness;
		try {
			await f.select();
			await session.prompt("plain one");
			expect(await session.compact()).toMatchObject({ summary: "DONOR SUMMARY", tokensBefore: 58951 });
			expect(f.readWire().filter((entry) => entry.prompt)).toEqual([
				{ prompt: "plain one" },
				{ prompt: "/compact" },
			]);
			expect(session.messages.filter((m) => m.role === "user")).toHaveLength(1);
		} finally {
			await f.close();
		}
		const bare = await fixture({ loan: true, compact: "absent", keepRecentTokens: 20000 });
		try {
			await bare.select();
			await bare.harness.session.prompt("plain one");
			await expect(bare.harness.session.compact()).rejects.toThrow("session too small");
		} finally {
			await bare.close();
		}
	});

	it("lends its tools to a sub-agent the donor announced, and to no other session", async () => {
		const f = await fixture({ loan: true });
		const { session } = f.harness;
		try {
			await f.select();
			await session.prompt("subagent");
			const wire = f.readWire();
			expect(wire.filter((entry) => "child" in entry)).toEqual([{ child: false }]);
			expect(wire.filter((entry) => "stranger" in entry)).toEqual([{ stranger: -32602 }, { stranger: -32602 }]);
			expect(readFileSync(join(f.dir, "child.txt"), "utf8")).toBe("from Pi");
			expect(existsSync(join(f.dir, "too-early.txt"))).toBe(false);
			expect(existsSync(join(f.dir, "nobody.txt"))).toBe(false);
			// It is a tool call of the host like any other, with its row and its result.
			expect(session.messages.filter((m) => m.role === "toolResult").map((m) => m.toolName)).toEqual(["write"]);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		} finally {
			await f.close();
		}
	});

	it("stops only the one lent call that the donor gives up on, says so, and goes on with the work", async () => {
		const f = await fixture({ loan: true });
		const { session } = f.harness;
		let prompt: Promise<void> | undefined;
		try {
			await f.select();
			prompt = session.prompt("reverse-cancel");
			await f.entered;
			writeFileSync(join(f.dir, "cancel-parked-call"), "");
			// The donor is answered at once, not when the tool has ended.
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ remoteCancelReply: -32800 }));
			expect(existsSync(join(f.dir, "next.txt"))).toBe(false);
			f.releasePolicy();
			await prompt;
			const wire = f.readWire();
			expect(wire.filter((entry) => entry.cancel)).toEqual([]);
			expect(wire.filter((entry) => "remoteCancelReply" in entry)).toHaveLength(1);
			expect(wire).toContainEqual({ afterGivingUp: expect.objectContaining({ isError: false }) });
			expect(existsSync(join(f.dir, "reverse-cancel.txt"))).toBe(false);
			expect(readFileSync(join(f.dir, "next.txt"), "utf8")).toBe("from Pi");
			const results = session.messages.filter((m) => m.role === "toolResult");
			expect(results.map((m) => m.isError)).toEqual([true, true, false]);
			expect(JSON.stringify(results[1].content)).toMatch(
				/The agent stopped waiting for this call after \d+ s\. It was stopped/,
			);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["went on"]);
		} finally {
			f.releasePolicy();
			await session.abort();
			await prompt;
			await f.close();
		}
	});

	it.each(["native-local", "native-idle", "native-reverse", "native-cancel-withdraw"])(
		"dismisses native review on %s",
		async (input) => {
			const f = await fixture({ loan: true, piTools: [], native: true });
			const opened = Promise.withResolvers<AbortSignal>();
			const decision = Promise.withResolvers<string>();
			let prompt: Promise<void> | undefined;
			try {
				await f.select({
					select: (_title, _options, opts) => {
						if (!opts?.signal) throw new Error("Missing native permission signal");
						opened.resolve(opts.signal);
						return decision.promise;
					},
				});
				prompt = f.harness.session.prompt(input);
				await vi.waitFor(() => expect(f.readWire()).toContainEqual({ prompt: input }));
				const signal = await opened.promise;
				if (input === "native-local" || input === "native-cancel-withdraw") await f.harness.session.abort();
				else writeFileSync(join(f.dir, "cancel-native-review"), "");
				await vi.waitFor(() => expect(signal.aborted).toBe(true));
				await vi.waitFor(() =>
					expect(["cancelled", -32800]).toContain(
						f.readWire().find((entry) => entry.nativeCancelled)?.nativeCancelled,
					),
				);
				decision.resolve("Allow once");
				await prompt;
				expect(f.readWire().filter((entry) => "nativeReply" in entry)).toHaveLength(1);
				if (input === "native-cancel-withdraw") {
					await f.harness.session.prompt("allow");
					expect(f.readWire().filter((entry) => entry.setup)).toHaveLength(1);
					expect(f.readWire().filter((entry) => entry.cancel)).toHaveLength(1);
				}
				expect(f.hook).not.toHaveBeenCalled();
			} finally {
				decision.resolve("Reject once");
				try {
					await f.harness.session.abort();
					await prompt;
				} finally {
					await f.close();
				}
			}
		},
	);

	it("dismisses native review and settles its request once during session close", async () => {
		const f = await fixture({ loan: true, piTools: [], native: true });
		const opened = Promise.withResolvers<AbortSignal>();
		const decision = Promise.withResolvers<string>();
		let prompt: Promise<void> | undefined;
		let closing: ReturnType<typeof f.close> | undefined;
		try {
			await f.select({
				select: (_title, _options, opts) => {
					if (!opts?.signal) throw new Error("Missing native permission signal");
					opened.resolve(opts.signal);
					return decision.promise;
				},
			});
			prompt = f.harness.session.prompt("native-close-withdraw");
			const signal = await opened.promise;
			closing = f.close();
			await vi.waitFor(() => expect(signal.aborted).toBe(true));
			decision.resolve("Allow once");
			await prompt;
			const wire = await closing;
			expect(wire.filter((entry) => "nativeReply" in entry)).toHaveLength(1);
			expect(["cancelled", -32800]).toContain(wire.find((entry) => entry.nativeReply)?.nativeReply);
			expect(wire.filter((entry) => entry.closeWithdrawn)).toHaveLength(1);
			expect(f.hook).not.toHaveBeenCalled();
		} finally {
			decision.resolve("Reject once");
			await prompt;
			await (closing ?? f.close());
		}
	});

	it("aborts a parked loan and settles its request once during session close", async () => {
		const f = await fixture({ loan: true });
		let prompt: Promise<void> | undefined;
		let closing: ReturnType<typeof f.close> | undefined;
		try {
			await f.select();
			prompt = f.harness.session.prompt("close-withdraw");
			await f.entered;
			closing = f.close();
			await vi.waitFor(() => expect(f.policyAborted).toHaveBeenCalledTimes(1));
			f.releasePolicy();
			await prompt;
			const wire = await closing;
			expect(wire.filter((entry) => "remoteCancelReply" in entry)).toEqual([{ remoteCancelReply: -32800 }]);
			expect(wire.filter((entry) => entry.closeWithdrawn)).toHaveLength(1);
			expect(existsSync(join(f.dir, "close-withdraw.txt"))).toBe(false);
		} finally {
			f.releasePolicy();
			await prompt;
			await (closing ?? f.close());
		}
	});

	it("lends codemode with its scripts scoped to the route's other lent tools", async () => {
		const f = await fixture({ loan: true, codemode: true, piTools: ["read", "codemode"], active: ["read", "write"] });
		try {
			writeFileSync(join(f.dir, "marker.txt"), "CM-MARKER");
			await f.select();
			// Lending codemode activates it; the active but unlent write stays out of the listing.
			expect(f.harness.session.getActiveToolNames()).toContain("codemode");
			await f.harness.session.prompt("codemode-read");
			const wire = f.readWire();
			expect(wire).toContainEqual(expect.objectContaining({ inventory: ["read", "codemode"] }));
			const description = wire.find((e) => e.description)?.description;
			expect(description).toContain("read");
			expect(description).not.toContain("tools.write");
			expect(lastScript(wire)).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([
						expect.objectContaining({ text: expect.stringContaining("read:CM-MARKER") }),
					]),
				}),
			});
			await f.harness.session.prompt("codemode-list");
			expect(lastScript(f.readWire())).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([
						expect.objectContaining({ text: expect.stringContaining(JSON.stringify(["read"])) }),
					]),
				}),
			});
			await f.harness.session.prompt("codemode-self");
			expect(lastScript(f.readWire())).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("absent:") })]),
				}),
			});
			await f.harness.session.prompt("codemode-write");
			expect(lastScript(f.readWire())).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([expect.objectContaining({ text: expect.stringMatching(/^blocked:/) })]),
				}),
			});
			expect(existsSync(join(f.dir, "nested.txt"))).toBe(false);
			expect(f.hook.mock.calls).not.toContainEqual(["write"]);
			// Each lent call gets its own scope: a later script still reads and still cannot write.
			await f.harness.session.prompt("codemode-read");
			expect(lastScript(f.readWire())).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([
						expect.objectContaining({ text: expect.stringContaining("read:CM-MARKER") }),
					]),
				}),
			});
			expect(existsSync(join(f.dir, "nested.txt"))).toBe(false);
			const nested = f.hook.mock.calls.filter(([name]) => name !== "codemode").map(([name]) => name);
			expect(nested).toEqual(["read", "read"]);
		} finally {
			await f.close();
		}
	});

	it.each([true, false])(
		"keeps pending and connected namespaces consistent with wildcard=%s",
		async (unrestricted) => {
			const f = await fixture({
				loan: true,
				codemode: true,
				namespaces: true,
				piTools: unrestricted ? ["*", "codemode"] : ["codemode", "read"],
				active: ["read"],
			});
			try {
				await f.select();
				await f.harness.session.prompt("codemode-namespace");
				const wire = f.readWire();
				const description = String(wire.find((e) => e.description)?.description);
				expect(description.includes("warming")).toBe(unrestricted);
				expect(description.includes("Connected namespace")).toBe(unrestricted);
				expect(JSON.stringify(wire)).toContain(unrestricted ? "from lab" : "not lent");
				expect(f.hook.mock.calls.some(([name]) => name === "lab__echo")).toBe(unrestricted);
			} finally {
				await f.close();
			}
		},
	);
	it("lends tool_search when active so deferred tools stay reachable, and search loads them into the loan", async () => {
		const f = await fixture({
			loan: false,
			codemode: true,
			toolSearch: true,
			active: ["read", "write", "tool_search"],
		});
		try {
			await f.select();
			await f.harness.session.prompt("tool-search");
			const wire = f.readWire();
			const inventory = wire.find((e) => e.inventory)?.inventory as string[];
			// The discovery tool rides the loan; the deferred tool itself stays undeclared.
			expect(inventory).toContain("tool_search");
			expect(inventory).not.toContain("probe");
			const search = wire.find((e) => e.search)?.search as { isError?: boolean; content?: { text: string }[] };
			expect(search.isError).toBe(false);
			expect(search.content?.[0]?.text).toContain("probe");
			// After tool_search loads probe, tools/list stays pinned (no cache bust), while
			// tools/call still routes to the newly active probe tool through Pi's loop.
			expect(wire.find((e) => e.afterTools)?.afterTools).toEqual(wire.find((e) => e.beforeTools)?.beforeTools);
			expect(wire.find((e) => e.afterSearch)?.afterSearch).not.toContain("probe");
			const probe = wire.find((e) => e.probe)?.probe as { isError?: boolean; content?: { text: string }[] };
			expect(probe.isError).toBe(false);
			expect(probe.content?.[0]?.text).toBe("from probe");
			expect(f.hook.mock.calls).toEqual(expect.arrayContaining([["tool_search"], ["probe"]]));
		} finally {
			await f.close();
		}
	});

	it("keeps tools/list and codemode description pinned when a pending namespace resolves mid-session", async () => {
		const f = await fixture({
			loan: false,
			codemode: true,
			lateNamespace: true,
			active: ["read", "write"],
		});
		try {
			await f.select();
			await f.harness.session.prompt("late-namespace");
			const wire = f.readWire();
			const before = wire.find((e) => e.beforeTools)?.beforeTools;
			const after = wire.find((e) => e.afterTools)?.afterTools;
			expect(after).toEqual(before);
			expect(lastScript(wire)).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([
						expect.objectContaining({ text: expect.stringContaining("from late") }),
					]),
				}),
			});
		} finally {
			await f.close();
		}
	});

	it("declares the native-eligible subset when the donor writes its own registry", async () => {
		const f = await fixture({ loan: true, nativeProfile: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			const declared = f
				.readWire()
				.filter((entry) => "declared" in entry)
				.at(-1)?.declared as Record<string, unknown>[];
			expect(declared.map((server) => server.name)).toEqual(["pi", "notes", "web"]);
			expect(declared[1]).toEqual({
				type: "stdio",
				name: "notes",
				command: join(homedir(), "bin/notes"),
				args: ["serve"],
				env: [{ name: "N", value: "1" }],
			});
			expect(declared[2]).toEqual({ type: "http", name: "web", url: "http://127.0.0.1:9/mcp" });
		} finally {
			await f.close();
		}
	});

	it("leaves session/new unchanged when the donor does not offer a native registry", async () => {
		const f = await fixture({ loan: true, nativeConfig: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			const declared = f
				.readWire()
				.filter((entry) => "declared" in entry)
				.at(-1)?.declared as Record<string, unknown>[];
			expect(declared).toEqual([expect.objectContaining({ type: "acp", name: "pi" })]);
		} finally {
			await f.close();
		}
	});

	it("opens the session without the native subset when the donor refuses late declarations", async () => {
		const f = await fixture({ loan: true, nativeProfile: true, refuseNative: true });
		const notify = vi.fn();
		try {
			await f.select({ notify });
			await f.harness.session.prompt("allow");
			const wire = f.readWire();
			expect(wire).toContainEqual({ refusedNative: ["pi", "notes", "web"] });
			const declared = wire.filter((entry) => "declared" in entry).at(-1)?.declared as Record<string, unknown>[];
			expect(declared).toEqual([expect.objectContaining({ type: "acp", name: "pi" })]);
			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify.mock.calls[0][0]).toContain("notes, web");
			// The warning must not point at a loan this route may not offer.
			expect(notify.mock.calls[0][0]).toContain("are not declared to the donor for this session");
			expect(notify.mock.calls[0][0]).toContain("only where this route offers Pi's tool loan");
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["Pi accepted"]);
		} finally {
			await f.close();
		}
	});

	it("keeps an active but unlent tool_search out of a named loan", async () => {
		const f = await fixture({
			loan: true,
			codemode: true,
			toolSearch: true,
			piTools: ["read", "codemode"],
			active: ["read", "write", "tool_search"],
		});
		try {
			await f.select();
			await f.harness.session.prompt("codemode-list");
			expect(f.readWire()).toContainEqual(expect.objectContaining({ inventory: ["read", "codemode"] }));
		} finally {
			await f.close();
		}
	});

	it("lends active tools and codemode by default", async () => {
		const f = await fixture({ loan: false, codemode: true, active: ["read", "write"] });
		try {
			writeFileSync(join(f.dir, "marker.txt"), "CM-MARKER");
			await f.select();
			await f.harness.session.prompt("codemode-both");
			const wire = f.readWire();
			expect(wire).toContainEqual(expect.objectContaining({ inventory: ["read", "write", "codemode"] }));
			expect(lastScript(wire)).toMatchObject({
				returned: expect.objectContaining({
					isError: false,
					content: expect.arrayContaining([
						expect.objectContaining({ text: expect.stringContaining("read:CM-MARKER") }),
					]),
				}),
			});
			expect(readFileSync(join(f.dir, "nested.txt"), "utf8")).toBe("from codemode");
			// Nested calls pass through Pi's own tool hooks, like any other call.
			expect(f.hook.mock.calls).toEqual(expect.arrayContaining([["read"], ["write"]]));
		} finally {
			await f.close();
		}
	});

	it("keeps a local codemode call unscoped", async () => {
		const faux = registerFauxProvider({});
		const harness = await createHarness({
			tools: [createTool("read", "/tmp"), createTool("write", tmpdir())],
			initialActiveToolNames: ["read", "write", "codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		try {
			harness.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: "return JSON.stringify(ALL_TOOLS.map((t) => t.name).sort())" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			const result = getToolResult(harness, "codemode");
			expect(result.isError).toBe(false);
			expect(
				result.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("\n"),
			).toContain(JSON.stringify(["read", "write"]));
		} finally {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
			faux.unregister();
		}
	});

	// Direct endpoints registered from the environment (no Roger catalog) lend through piTools too.
	describe("environment-registered ACP2 endpoints", () => {
		const loanPeer = fileURLToPath(new URL("../fixtures/acp-pi-loan-agent.mjs", import.meta.url));
		it.each([
			{ variable: "PI_ACP_AGENTS", form: "stdio" },
			{ variable: "PI_ACP_V2_AGENTS", form: "roger" },
		])("lends tools from a $form endpoint named in $variable", async ({ variable, form }) => {
			// The fixture writes its wire file next to the path it is given; read it back by the same name.
			const dir = mkdtempSync(join(tmpdir(), "pi-acp-env-loan-"));
			const wire = join(dir, "wire");
			vi.stubEnv(
				variable,
				JSON.stringify({
					direct:
						form === "stdio"
							? { cwd: dir, command: [process.execPath, loanPeer, wire], piTools: ["write"] }
							: { cwd: dir, peer: "local", piTools: ["write"] },
				}),
			);
			vi.stubEnv("PI_ACP_LOAN_FIXTURE", loanPeer);
			vi.stubEnv("PI_ACP_LOAN_NODE", process.execPath);
			writeFileSync(
				join(dir, "roger"),
				`#!/bin/sh
[ "$1 $2 $3" = "acp connect --local" ] && exec "$PI_ACP_LOAN_NODE" "$PI_ACP_LOAN_FIXTURE" "${wire}"
exit 1
`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
			const harness = await createHarness({
				tools: [createTool("read", dir), createTool("write", dir)],
				initialActiveToolNames: ["write"],
				extensionFactories: [acp],
			});
			try {
				await harness.session.setModel(harness.session.modelRuntime.getModel("ACPx", "direct")!);
				await harness.session.prompt("allow");
				const entries = readFileSync(wire, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(entries).toContainEqual({ setup: true, loan: true });
				expect(entries).toContainEqual(expect.objectContaining({ inventory: ["write"] }));
				expect(entries).toContainEqual({ approval: { outcome: "selected", optionId: "allow" } });
				expect(entries).toContainEqual({ returned: expect.objectContaining({ isError: false }) });
				expect(readFileSync(join(dir, "allow.txt"), "utf8")).toBe("from Pi");
				expect(getAssistantTexts(harness).filter(Boolean)).toEqual(["Pi accepted"]);
			} finally {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				harness.cleanup();
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it.each([{}, { piTools: [] }])("distinguishes omitted and empty endpoint grants: %j", async (options) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-acp-env-loan-"));
			const wire = join(dir, "wire");
			vi.stubEnv(
				"PI_ACP_V2_AGENTS",
				JSON.stringify({ plain: { cwd: dir, command: [process.execPath, loanPeer, wire], ...options } }),
			);
			const harness = await createHarness({
				tools: [createTool("read", dir), createTool("write", dir)],
				initialActiveToolNames: ["write"],
				extensionFactories: [acp],
			});
			try {
				await harness.session.setModel(harness.session.modelRuntime.getModel("acp", "plain")!);
				await harness.session.prompt("allow");
				const lent = !("piTools" in options);
				expect(readFileSync(wire, "utf8")).toContain(`"loan":${lent}`);
				expect(getAssistantTexts(harness).filter(Boolean)).toEqual([lent ? "Pi accepted" : "no loan"]);
			} finally {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				harness.cleanup();
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it.each(["ACPx", "acpx", "acp"])(
			"lets PI_ACP_X_AGENTS win for the %s launch and keeps other agents",
			async (provider) => {
				const dir = mkdtempSync(join(tmpdir(), "pi-acp-env-alias-"));
				vi.stubEnv(
					"PI_ACP_AGENTS",
					JSON.stringify({
						kept: { cwd: dir, command: [process.execPath, loanPeer, join(dir, "kept.wire")] },
						shared: { cwd: dir, command: [join(dir, "wrong-base-launch")] },
					}),
				);
				vi.stubEnv(
					"PI_ACP_V2_AGENTS",
					JSON.stringify({
						second: { cwd: dir, command: [process.execPath, loanPeer, join(dir, "second.wire")] },
						shared: { cwd: dir, command: [join(dir, "wrong-acp2-launch")] },
					}),
				);
				vi.stubEnv(
					"PI_ACP_X_AGENTS",
					JSON.stringify({
						shared: {
							cwd: dir,
							command: [process.execPath, loanPeer, join(dir, "shared.wire")],
							piTools: ["write"],
						},
					}),
				);
				const harness = await createHarness({
					tools: [createTool("read", dir), createTool("write", dir)],
					initialActiveToolNames: ["write"],
					extensionFactories: [acp],
				});
				try {
					const { session } = harness;
					const runtime = session.modelRuntime;
					expect(
						runtime
							.getModels("ACPx")
							.map((model) => model.id)
							.sort(),
					).toEqual(["kept", "second", "shared"]);
					await session.setModel(runtime.getModel(provider, "shared")!);
					await session.prompt("allow");
					expect(session.messages.at(-1)).toMatchObject({ provider, stopReason: "stop" });
					expect(readFileSync(join(dir, "shared.wire"), "utf8")).toContain('"loan":true');
					expect(readFileSync(join(dir, "allow.txt"), "utf8")).toBe("from Pi");
				} finally {
					await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					harness.cleanup();
					rmSync(dir, { recursive: true, force: true });
				}
			},
		);

		it("rejects piTools on a direct ACP1 endpoint", async () => {
			vi.stubEnv(
				"PI_ACP_V1_AGENTS",
				JSON.stringify({ old: { cwd: tmpdir(), command: [process.execPath], piTools: ["write"] } }),
			);
			await expect(createHarness({ extensionFactories: [acp] })).rejects.toThrow(/Invalid PI_ACP_V1_AGENTS/);
		});
	});

	it.each([
		{ loan: true, piTools: [] },
		{ loan: false, defaultPiTools: [] },
	])("does not lend with an explicit empty grant (%j)", async (options) => {
		const f = await fixture(options);
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			expect(f.readWire()).toContainEqual({ setup: true, loan: false });
			expect(f.readWire()).toContainEqual({ unrelated: { outcome: "cancelled" } });
			expect(getAssistantTexts(f.harness)).toEqual(["no loan"]);
			expect(f.hook).not.toHaveBeenCalled();
		} finally {
			await f.close();
		}
	});
});

describe("pinned loan listing", () => {
	it("lists a self-referencing schema once and keeps that listing", async () => {
		const parameters: Record<string, unknown> = { type: "object", properties: {} };
		(parameters.properties as Record<string, unknown>).self = parameters;
		const loan = new PiToolLoan(
			{
				getActiveTools: () => ["cyclic"],
				getAllTools: () => [{ name: "cyclic", description: "Cyclic schema tool", parameters }],
				setToolCallScope: () => {},
				getPendingNamespaces: () => [],
				getSettings: () => ({}),
			} as unknown as ConstructorParameters<typeof PiToolLoan>[0],
			["*"],
		);
		const context = {
			method: "tools/list",
			params: {},
			signal: new AbortController().signal,
		} as unknown as Parameters<typeof loan.handle>[0];
		type Listing = {
			result: { cacheScope: string; ttlMs: number; tools: { name: string; inputSchema: Record<string, unknown> }[] };
		};
		const first = (await loan.handle(context)) as unknown as Listing;
		const [tool] = first.result.tools;
		expect(first.result.tools.map((entry) => entry.name)).toEqual(["cyclic"]);
		expect(tool.inputSchema).not.toBe(parameters);
		expect((tool.inputSchema.properties as Record<string, unknown>).self).toBe(tool.inputSchema);
		const second = (await loan.handle(context)) as unknown as Listing;
		expect(second.result.tools).toBe(first.result.tools);
	});
});
