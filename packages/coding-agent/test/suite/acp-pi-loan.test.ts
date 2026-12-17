import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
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

async function fixture(options: { loan: boolean; remote?: boolean }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-loan-"));
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	vi.stubEnv("PI_LOAN_FIXTURE", peer);
	vi.stubEnv("PI_LOAN_NODE", process.execPath);
	writeFileSync(
		join(dir, "roger.json"),
		JSON.stringify(options.loan ? { piTools: { "acp2/fixture": ["read", "write"] } } : {}),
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
						(event.input.path === "remote-cancel.txt" || event.input.path === "reverse-cancel.txt")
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
		async select() {
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });
			const model = harness.session.modelRuntime.getModel("ACP2", "fixture/fixture");
			expect(model).toBeDefined();
			await harness.session.setModel(model!);
		},
		async close() {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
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
		{ input: "remote-cancel", sessionCancels: 0 },
		{ input: "reverse-cancel", sessionCancels: 1 },
	])("settles a parked write once on $input and reuses the session", async ({ input, sessionCancels }) => {
		const f = await fixture({ loan: true });
		let prompt: Promise<void> | undefined;
		try {
			await f.select();
			prompt = f.harness.session.prompt(input);
			await f.entered;
			writeFileSync(join(f.dir, "cancel-parked-call"), "");
			await vi.waitFor(() => expect(f.readWire()).toContainEqual({ remoteCancelReply: -32800 }));
			f.releasePolicy();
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
