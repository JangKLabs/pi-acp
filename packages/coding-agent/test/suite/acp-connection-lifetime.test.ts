import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { registerAgent } from "../../src/extensions/acp/index.ts";
import { acpV1 } from "../../src/extensions/acp/v1.ts";
import { acpV2 } from "../../src/extensions/acp/v2.ts";
import { createHarness } from "./harness.ts";

const peer = fileURLToPath(new URL("../fixtures/acp-cancel-agent.mjs", import.meta.url));

describe.each([acpV1, acpV2])("$name connection lifetime", (family) => {
	async function open(mode?: string) {
		const dir = mkdtempSync(join(tmpdir(), "pi-acp-lifetime-"));
		const other = family === acpV1 ? acpV2 : acpV1;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					const launch = {
						command: process.execPath,
						args: [peer, dir, mode ?? ""],
						cwd: dir,
						start: "select",
					} as const;
					for (const modelId of ["alpha", "beta"]) {
						registerAgent(pi, family, modelId, { ...launch, args: [...launch.args], modelId });
					}
					registerAgent(pi, other, "alpha", { ...launch, args: [...launch.args], modelId: "alpha" });
				},
			],
		});
		const { session } = harness;
		const select = (id: string, adapter = family) =>
			session.setModel(session.modelRuntime.getModel(adapter.provider, id)!);
		await select("alpha");
		return {
			session,
			select,
			other,
			release: () => writeFileSync(join(dir, "release"), "1"),
			async prompt(text: string) {
				await session.prompt(text);
				return session.messages.at(-1);
			},
			wire(method: string) {
				return readFileSync(join(dir, "wire"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
					.filter((frame) => frame.method === method);
			},
			closedOnEof(pid: number) {
				return existsSync(join(dir, `eof-${pid}`));
			},
			async close(check?: () => void) {
				try {
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					check?.();
				} finally {
					harness.cleanup();
					rmSync(dir, { recursive: true, force: true });
				}
			},
		};
	}

	it("keeps the session after a rejection, then selects another model on the same endpoint", async () => {
		const client = await open();
		try {
			expect(await client.prompt("reject prompt")).toMatchObject({ stopReason: "error", retryable: false });
			await client.select("beta");
			expect(await client.prompt("next")).toMatchObject({ content: [{ text: "answer: next" }] });
			const [previous, next] = client.wire("session/prompt");
			expect(client.wire("initialize")).toHaveLength(1);
			expect(client.wire("session/new")).toHaveLength(1);
			expect(client.wire("session/close")).toHaveLength(0);
			expect(client.wire("session/set_config_option")).toMatchObject([
				{
					pid: previous.pid,
					params: {
						sessionId: previous.params.sessionId,
						value: "beta",
					},
				},
			]);
			expect(next).toMatchObject({ pid: previous.pid, params: { sessionId: previous.params.sessionId } });
		} finally {
			await client.close();
		}
	});

	it("closes the old ACP endpoint when selecting a different one", async () => {
		const client = await open();
		try {
			await client.prompt("old");
			await client.select("alpha", client.other);
			await client.prompt("new");
			const [previous, next] = client.wire("session/prompt");
			expect(client.wire("session/close")).toMatchObject([
				{ pid: previous.pid, params: { sessionId: previous.params.sessionId } },
			]);
			expect(next.pid).not.toBe(previous.pid);
			expect(next.params.sessionId).not.toBe(previous.params.sessionId);
		} finally {
			await client.close();
		}
	});

	it("keeps stdout open while the ACP peer handles stdin EOF", async () => {
		const client = await open("cleanup");
		await client.prompt("before shutdown");
		const [{ pid }] = client.wire("session/prompt");
		await client.close(() => expect(client.closedOnEof(pid)).toBe(true));
	});

	it("resumes after actual transport loss without repeating the ambiguous input", async () => {
		const client = await open();
		try {
			await client.prompt("before");
			expect(await client.prompt("lose transport")).toMatchObject({ stopReason: "error" });
			expect(await client.prompt("after")).toMatchObject({ content: [{ text: "answer: after" }] });
			const [before, lost, recovered] = client.wire("session/prompt");
			expect(client.wire("session/new")).toHaveLength(1);
			expect(client.wire("session/resume")).toMatchObject([{ params: { sessionId: before.params.sessionId } }]);
			expect(lost.pid).toBe(before.pid);
			expect(recovered.pid).not.toBe(before.pid);
			expect(recovered.params).toMatchObject({
				sessionId: before.params.sessionId,
				prompt: [{ type: "text", text: "after" }],
			});
		} finally {
			await client.close();
		}
	});

	it("does not poison the first prompt after setup failed during selection", async () => {
		const client = await open("preflight");
		try {
			expect(await client.prompt("first")).toMatchObject({ content: [{ text: "answer: first" }] });
			expect(client.wire("initialize")).toHaveLength(2);
			expect(client.wire("session/new")).toHaveLength(1);
			expect(client.wire("session/prompt")).toHaveLength(1);
		} finally {
			await client.close();
		}
	});

	if (family === acpV2)
		it("tries a plain v2 session when the peer omits the session marker", async () => {
			const client = await open("sparse");
			try {
				expect(await client.prompt("hello")).toMatchObject({ content: [{ text: "answer: hello" }] });
				expect(client.wire("initialize")).toMatchObject([{ params: { protocolVersion: 2 } }]);
				expect(client.wire("session/new")).toMatchObject([{ params: { mcpServers: [] } }]);
				expect(client.wire("session/prompt")).toHaveLength(1);
			} finally {
				await client.close();
			}
		});

	if (family === acpV2)
		it.each(["echo", "running"])("waits for delayed primary %s before steering", async (last) => {
			const client = await open("steering");
			const first = client.prompt(`wait for delayed ${last}`);
			try {
				await vi.waitFor(() => expect(client.wire("session/prompt")).toHaveLength(1));
				const steer = client.session.steer("second").catch((error: unknown) => error);
				try {
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(client.wire("session/prompt")).toHaveLength(1);
				} finally {
					client.release();
					expect(await steer).toBe("handled");
				}
				await first;
				const [primary, inserted] = client.wire("session/prompt");
				expect(inserted.params._meta["pi.sameTurnSteering"]).toBe("input-1");
				expect(inserted.params.idempotencyKey).not.toBe(primary.params.idempotencyKey);
				expect(client.session.pendingMessageCount).toBe(0);
			} finally {
				client.release();
				if (client.session.isStreaming) await client.session.abort();
				await first;
				await client.close();
			}
		});

	if (family === acpV2)
		it("retries one known-uninserted internal prompt error with the same key", async () => {
			const client = await open();
			try {
				expect(await client.prompt("retry prompt")).toMatchObject({ content: [{ text: "answer: retry prompt" }] });
				await client.prompt("retry prompt");
				const [initial, retry, newSubmission] = client.wire("session/prompt");
				expect(client.wire("session/prompt")).toHaveLength(3);
				expect(retry).toMatchObject({ pid: initial.pid, params: initial.params });
				expect(retry.id).not.toBe(initial.id);
				expect(initial.params.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
				expect(newSubmission.params.idempotencyKey).not.toBe(initial.params.idempotencyKey);
			} finally {
				await client.close();
			}
		});
});
