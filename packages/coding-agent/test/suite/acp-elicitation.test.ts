import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionMode, ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { registerAgent } from "../../src/extensions/acp/index.ts";
import { acpV1 } from "../../src/extensions/acp/v1.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness, createTestUiContext, getAssistantTexts } from "./harness.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-elicitation-agent.mjs", import.meta.url));

function choose(options: string[], label: string): string {
	const option = options.find((o) => o.includes(label));
	expect(option, JSON.stringify(options)).toBeDefined();
	return option!;
}

describe.each([acpV1, acpV2])("$name outer elicitation", (family) => {
	async function start(updates: Partial<ExtensionUIContext>, mode: ExtensionMode = "tui", fixtureMode?: string) {
		const dir = mkdtempSync(join(tmpdir(), "pi-acp-elicitation-"));
		const pidFile = join(dir, "pid");
		const otherFamily = family === acpV1 ? acpV2 : acpV1;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					registerAgent(pi, family, "reservation", {
						command: process.execPath,
						args: [peer, pidFile, fixtureMode ?? ""],
					});
					registerAgent(pi, otherFamily, "other", { command: process.execPath, args: [peer] });
				},
			],
		});
		const { session } = harness;
		await session.bindExtensions({ mode, uiContext: createTestUiContext(updates) });
		await session.setModel(session.modelRuntime.getModel(family.provider, "reservation")!);
		return {
			session,
			async replaceModel() {
				await session.setModel(session.modelRuntime.getModel(otherFamily.provider, "other")!);
			},
			disconnect() {
				process.kill(Number(readFileSync(pidFile, "utf8")));
			},
			async prompt(text: string) {
				await session.prompt(text);
				return JSON.parse(getAssistantTexts(harness).at(-1)!);
			},
			async close() {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				harness.cleanup();
				rmSync(dir, { recursive: true, force: true });
			},
		};
	}

	it("requires user submission and sends typed values, not display labels", async () => {
		const actions = [
			"Seat",
			"Window",
			"Passengers",
			"Quiet carriage",
			"No",
			"Extras",
			"tea",
			"Done",
			"Seat",
			"Aisle",
			"Submit",
		];
		const invalidThenValid = ["9", "2"];
		const client = await start({
			select: async (title, options) => {
				expect(title).toContain("reservation");
				return choose(options, actions.shift()!);
			},
			input: async (title) => {
				expect(title).toContain("Passengers");
				if (invalidThenValid.length === 1) expect(title).toContain("expected <= 4");
				return invalidThenValid.shift();
			},
		});
		try {
			expect(await client.prompt("fill")).toEqual({
				advertised: family === acpV1 ? { form: {} } : { form: {}, url: {} },
				responses: {
					form: { action: "accept", content: { seat: "aisle", count: 2, quiet: false, extras: ["tea"] } },
				},
			});
			expect(actions).toEqual([]);
		} finally {
			await client.close();
		}
	});

	it.each(["Decline", "Cancel"])("returns %s without content", async (action) => {
		const client = await start({ select: async (_title, options) => choose(options, action) });
		try {
			expect(await client.prompt("form")).toMatchObject({ responses: { form: { action: action.toLowerCase() } } });
		} finally {
			await client.close();
		}
	});

	it("answers forms in rpc mode with the same typed content as the TUI", async () => {
		const actions = ["Seat", "Window", "Passengers", "Quiet carriage", "No", "Extras", "tea", "Done", "Submit"];
		const client = await start(
			{
				select: async (_title, options) => choose(options, actions.shift()!),
				input: async () => "2",
			},
			"rpc",
		);
		try {
			expect(await client.prompt("fill")).toMatchObject({
				advertised: family === acpV1 ? { form: {} } : { form: {}, url: {} },
				responses: {
					form: { action: "accept", content: { seat: "window", count: 2, quiet: false, extras: ["tea"] } },
				},
			});
			expect(actions).toEqual([]);
		} finally {
			await client.close();
		}
	});

	it.each(["print", "json"] as const)("does not expose forms in %s mode", async (mode) => {
		const select = vi.fn(async () => undefined);
		const client = await start({ select }, mode);
		try {
			expect(await client.prompt("form")).toEqual({
				advertised: null,
				responses: { form: family === acpV1 ? -32602 : -32601 },
			});
			expect(select).not.toHaveBeenCalled();
		} finally {
			await client.close();
		}
	});

	it("rejects unsupported modes, schemas and stale scopes without changing permission policy", async () => {
		const select = vi.fn(async () => undefined);
		const client = await start({ select });
		try {
			expect(await client.prompt("invalid")).toMatchObject({
				responses: {
					url: -32602,
					invalid: -32602,
					other: -32602,
					expired: -32602,
					permission: { outcome: { outcome: "cancelled" } },
				},
			});
			expect(select).toHaveBeenCalledTimes(family === acpV2 ? 1 : 0);
		} finally {
			await client.close();
		}
	});

	it("dismisses only the form named by a wire cancellation", async () => {
		const firstAborted = Promise.withResolvers<void>();
		const client = await start({
			select: async (title, options, opts) => {
				if (title.includes("First request")) {
					await new Promise<void>((resolve) =>
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
					);
					firstAborted.resolve();
					return undefined;
				}
				expect(title).toContain("Second request");
				await firstAborted.promise;
				expect(opts?.signal?.aborted).toBe(false);
				return choose(options, "Decline");
			},
		});
		try {
			expect(await client.prompt("cancel one")).toMatchObject({
				responses: {
					first: { action: "cancel" },
					second: { action: "decline" },
				},
			});
		} finally {
			await client.close();
		}
	});

	it.each(["peer loss", "different ACP endpoint"])("dismisses a pending form on %s", async (cause) => {
		const opened = Promise.withResolvers<AbortSignal>();
		const dismissed = Promise.withResolvers<void>();
		const client = await start({
			select: async (_title, _options, opts) => {
				const signal = opts!.signal!;
				return new Promise<undefined>((resolve) => {
					signal.addEventListener(
						"abort",
						() => {
							dismissed.resolve();
							resolve(undefined);
						},
						{ once: true },
					);
					opened.resolve(signal);
				});
			},
		});
		try {
			const turn = client.session.prompt("form");
			const signal = await opened.promise;
			if (cause === "peer loss") client.disconnect();
			else await client.replaceModel();
			await dismissed.promise;
			await turn;
			expect(signal.aborted).toBe(true);
		} finally {
			await client.close();
		}
	});

	it("allows a request-scoped form while the matching setup request is pending", async () => {
		const client = await start(
			{
				select: async (title, options) => {
					expect(title).toContain("Configure the reservation");
					return choose(options, "Submit");
				},
			},
			"tui",
			"request-scope",
		);
		try {
			expect(await client.prompt("report")).toMatchObject({
				responses: { setup: { action: "accept", content: {} } },
			});
		} finally {
			await client.close();
		}
	});
});
