import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { createTool } from "../../src/core/tools/index.ts";
import roger from "../../src/extensions/roger/index.ts";
import { createHarness, createTestUiContext, getAssistantTexts, getToolResult } from "./harness.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-pi-loan-agent.mjs", import.meta.url));
const row = {
	key: "acp2/fixture/fixture",
	target: "fixture",
	harness: "fixture",
	harness_label: "Fixture",
	acp_version: 2,
	model_id: "fixture",
	display_name: "Fixture",
	transport: "local",
};

async function fixture(options: { loan: boolean; remote?: boolean; native?: boolean; thinking?: boolean }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-loan-"));
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	vi.stubEnv("PI_LOAN_FIXTURE", peer);
	vi.stubEnv("PI_LOAN_NODE", process.execPath);
	writeFileSync(
		join(dir, "roger.json"),
		JSON.stringify({
			...(options.loan && { piTools: { "acp2/fixture": ["read", "write"] } }),
			...(options.thinking && {
				sessionOptions: { "acp2/fixture": { thinkingLevels: ["low", "medium", "high"], images: true } },
			}),
			...(options.native && {
				piNativePermissions: { "acp2/fixture": ["write_file", "call_mcp_tool", "mcp_other_write_file"] },
			}),
		}),
	);
	writeFileSync(
		join(dir, "catalog"),
		JSON.stringify({ version: 1, models: [{ ...row, transport: options.remote ? "remote" : "local" }] }),
	);
	writeFileSync(
		join(dir, "roger"),
		`#!/bin/sh
D="$PI_CODING_AGENT_DIR"
case "$*" in
  'acp list --json --no-probe') exec cat "$D/catalog" ;;
  'acp open acp2/fixture/fixture') exec "$PI_LOAN_NODE" "$PI_LOAN_FIXTURE" "$D/wire" ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	const hook = vi.fn();
	const entered = Promise.withResolvers<void>();
	const releasePolicy = Promise.withResolvers<void>();
	const policyAborted = vi.fn();
	const harness = await createHarness({
		tools: [createTool("read", dir), createTool("write", dir)],
		initialActiveToolNames: ["write"],
		extensionFactories: [
			roger,
			(pi) => {
				pi.on("tool_call", async (event, ctx) => {
					hook(event.toolName);
					if (event.toolName === "write" && event.input.path === "veto.txt")
						return { block: true, reason: "Pi policy veto" };
					if (
						event.toolName === "write" &&
						(event.input.path === "remote-cancel.txt" ||
							event.input.path === "reverse-cancel.txt" ||
							event.input.path === "cancel-withdraw.txt" ||
							event.input.path === "close-withdraw.txt" ||
							event.input.path === "thinking.txt")
					) {
						const signal = ctx.signal;
						if (!signal) throw new Error("Missing Pi tool policy signal");
						signal.addEventListener("abort", policyAborted, { once: true });
						entered.resolve();
						try {
							await releasePolicy.promise;
						} finally {
							signal.removeEventListener("abort", policyAborted);
						}
					}
					if (event.toolName === "write" && event.input.path === "cancel.txt") {
						const signal = ctx.signal;
						if (!signal) throw new Error("Missing Pi tool policy signal");
						entered.resolve();
						if (!signal.aborted)
							await new Promise<void>((resolve) =>
								signal.addEventListener("abort", () => resolve(), { once: true }),
							);
						return { block: true, reason: "Pi abort reached the tool policy" };
					}
				});
				pi.on("tool_result", (event) => ({
					content: [...event.content, { type: "text", text: "Pi result hook" }],
				}));
			},
		],
	});
	return {
		dir,
		harness,
		hook,
		entered: entered.promise,
		releasePolicy: releasePolicy.resolve,
		policyAborted,
		readWire: () =>
			readFileSync(join(dir, "wire"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		async select(ui: Partial<ExtensionUIContext> | false = {}, mode: "tui" | "rpc" = "tui") {
			await harness.session.bindExtensions(
				ui === false ? { mode: "print" } : { mode, uiContext: createTestUiContext(ui) },
			);
			const model = harness.session.modelRuntime.getModel("ACP2", "fixture/fixture");
			expect(model).toBeDefined();
			await harness.session.setModel(model!);
		},
		async close() {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			const wire = readFileSync(join(dir, "wire"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
			return wire;
		},
	};
}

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

	it.each([
		{ native: true, remote: false, hasUI: false },
		{ native: true, remote: true, hasUI: true },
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

	it.each([{ loan: false }, { loan: true, remote: true }])(
		"does not lend on non-opted-in or remote routes (%j)",
		async (options) => {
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
		},
	);
});
