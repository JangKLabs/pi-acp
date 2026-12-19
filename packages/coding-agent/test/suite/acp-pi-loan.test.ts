import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { createLoanFixture as fixture } from "./acp-loan-fixture.ts";
import { getAssistantTexts, getToolResult } from "./harness.ts";

describe.skipIf(process.platform === "win32")("local Roger ACP2 Pi tool lending", () => {
	it("runs only the active scoped loan through the same Pi tool hooks and one ACP prompt per turn", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			await f.harness.session.prompt("veto");
			const wire = f.readWire();
			expect(wire).toContainEqual({ setup: true, loan: true, eager: ["pi"] });
			expect(wire.filter((entry) => entry.prompt)).toEqual([{ prompt: "allow" }, { prompt: "veto" }]);
			expect(wire).toContainEqual({ inventory: ["write"], hasWriteParameters: true, toolsCapability: true });
			expect(wire).toContainEqual({ unrelated: { outcome: "cancelled" } });
			expect(wire).toContainEqual({ lazy: { outcome: "cancelled" } });
			expect(wire).toContainEqual({ wrongSession: { outcome: "cancelled" } });
			expect(wire).toContainEqual({ approval: { outcome: "selected", optionId: "allow" } });
			expect(wire).toContainEqual({ unlistedRejected: true });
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

	it("keeps a parked tool continuation at the dispatched thinking level without replaying its image", async () => {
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
			session.setThinkingLevel("high");
			f.releasePolicy();
			await pending;
			expect(session.messages.at(-1)).toMatchObject({ thinkingLevel: "medium", stopReason: "stop" });
			await session.prompt("allow");
			expect(f.readWire().filter((entry) => entry.thought || entry.prompt)).toEqual([
				{ thought: "medium" },
				{ prompt: "thinking", blocks: [{ type: "text", text: "thinking" }, image] },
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

	it.each([
		{ input: "remote-cancel", sessionCancels: 0, localAbort: false },
		{ input: "reverse-cancel", sessionCancels: 1, localAbort: false },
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
		const f = await fixture({ loan: false, native: true });
		try {
			const select = vi
				.fn<ExtensionUIContext["select"]>(async (_title, options) =>
					options.includes("Next page") ? "Next page" : "Reject once",
				)
				.mockResolvedValueOnce("Allow once");
			await f.select({ select }, mode);
			await f.harness.session.prompt("native-review");
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ nativeIdle: { outcome: "cancelled" } }));
			expect(f.readWire()).toContainEqual({ nativeInvalid: Array(6).fill("cancelled") });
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
			expect(title).not.toContain("Untrusted guest title");
			expect(options).toEqual(["Reject once", "Allow once"]);
			expect(dialog?.blockedKind).toBe("permission");
			expect(pages.length).toBeGreaterThan(1);
			for (const [, choices] of pages.slice(0, -1)) expect(choices).not.toContain("Allow once");
			expect(pages.at(-1)?.[1]).toContain("Allow once");
			const args = pages.map(([page]) => page.slice(page.indexOf("\n") + 1)).join("");
			expect(args).not.toContain("\u001b");
			expect(args).not.toContain("\u202e");
			expect(JSON.parse(args)).toEqual({ Path: "other.txt", Content: `${"abc ".repeat(400)}\u001b[2J\u202eend` });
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
			expect(f.readWire()).toContainEqual({ setup: true, loan: true, eager: ["pi"] });
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["Pi accepted"]);
			expect(readFileSync(join(f.dir, "allow.txt"), "utf8")).toBe("from Pi");
		} finally {
			await f.close();
		}
		const native = await fixture({ loan: false, native: true, remote: true });
		try {
			const select = vi
				.fn<ExtensionUIContext["select"]>()
				.mockResolvedValueOnce("Allow once")
				.mockResolvedValue("Reject once");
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
	])("keeps native permissions closed on ineligible routes (%j)", async ({ hasUI, ...route }) => {
		const f = await fixture({ loan: false, ...route });
		try {
			const select = vi.fn<ExtensionUIContext["select"]>().mockResolvedValue("Allow once");
			await f.select(hasUI ? { select } : false);
			await f.harness.session.prompt("native-ineligible");
			expect(f.readWire()).toContainEqual({ nativeCancelled: "cancelled" });
			expect(select).not.toHaveBeenCalled();
		} finally {
			await f.close();
		}
	});

	it.each(["native-local", "native-idle", "native-reverse", "native-cancel-withdraw"])(
		"dismisses native review on %s",
		async (input) => {
			const f = await fixture({ loan: false, native: true });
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
		const f = await fixture({ loan: false, native: true });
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

	it.each([{ loan: false }])("does not lend on non-opted-in routes (%j)", async (options) => {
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
