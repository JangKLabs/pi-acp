import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import acp from "../../src/extensions/acp/index.ts";
import { createHarness, getAssistantTexts } from "./harness.ts";

it("delivers standalone extension turns to ACP without replaying adjacent context", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-acp-inbox-"));
	const command = [process.execPath, fileURLToPath(new URL("../fixtures/acp-agent.mjs", import.meta.url))];
	vi.stubEnv("PI_ACP_X_AGENTS", JSON.stringify({ worker: { cwd, command } }));
	const harness = await createHarness({ extensionFactories: [acp] });
	const { session } = harness;
	try {
		await session.setModel(session.modelRuntime.getModel("ACPx", "worker")!);
		await session.sendCustomMessage({ customType: "status", content: "not a prompt", display: true });
		await session.sendCustomMessage(
			{ customType: "inbox", content: "user → C: Begin the confirmed build.", display: true },
			{ triggerTurn: true, deliverAs: "steer" },
		);
		await session.sendCustomMessage(
			{ customType: "async_bash_result", content: [{ type: "text", text: "Job completed" }], display: true },
			{ triggerTurn: true },
		);
		await session.prompt("next");
		expect(getAssistantTexts(harness)).toEqual([
			"answer 1: user → C: Begin the confirmed build.",
			"answer 2: Job completed",
			"answer 3: next",
		]);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		rmSync(cwd, { recursive: true, force: true });
	}
});
