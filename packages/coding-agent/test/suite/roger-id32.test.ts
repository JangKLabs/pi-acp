import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it, vi } from "vitest";
import rogerId32 from "../../examples/extensions/roger-id32.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

const binary = process.env.PI_ACP_TEST_ROGER_SYNTH_BIN;

it.skipIf(!binary)(
	"runs two signed attachments in a private binding without sending an ACP prompt",
	async ({ onTestFinished }) => {
		// Resolve the exact build under test even when its original filename isn't roger.
		const bin = mkdtempSync(join(tmpdir(), "roger-test-"));
		onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
		copyFileSync(binary!, join(bin, process.platform === "win32" ? "roger.exe" : "roger"));
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		vi.stubEnv("ROGER_ACP_OWNER_EPOCH", "unrelated-host-epoch");
		vi.stubEnv("ROGER_ACP_CONFIG", "not-the-example-catalog");
		const notices: string[] = [];
		const harness = await createHarness({ extensionFactories: [rogerId32] });
		try {
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (text) => notices.push(text) }),
			});
			await harness.session.prompt("/roger-id32");
			expect(notices).toEqual([
				expect.stringMatching(/^Roger owner [0-9a-f]{64}: 2 attachments, mismatched epoch refused$/),
			]);
			expect(harness.session.messages).toEqual([]);
		} finally {
			harness.cleanup();
		}
	},
	30_000,
);
