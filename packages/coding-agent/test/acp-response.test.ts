import { getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { AcpResponse } from "../src/extensions/acp/response.ts";

function response() {
	return new AcpResponse(getModel("openai", "gpt-4o"), vi.fn(), () => false, vi.fn());
}

async function collect(turn: AcpResponse) {
	const events = [];
	for await (const event of turn.stream) events.push(event);
	return events;
}

describe("ACP thinking intervals", () => {
	it("ends before the tool, its update and the answer, even when the thought ID is reused", async () => {
		const turn = response();
		turn.write("a", "thinking", "first", "append");
		turn.observations.report({ toolCallId: "call", name: "read" });
		turn.write("a", "thinking", "second", "append");
		turn.observations.report({ toolCallId: "call", status: "completed" });
		turn.write("a", "thinking", "third", "append");
		turn.write("a", "text", "answer", "append");
		turn.finish("end_turn");

		const events = await collect(turn);
		expect(events.map((e) => e.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"observed_tools",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"observed_tools",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(events.flatMap((e) => (e.type === "thinking_end" ? [[e.contentIndex, e.content]] : []))).toEqual([
			[0, "first"],
			[1, "second"],
			[2, "third"],
		]);
	});

	it("corrects a full snapshot spanning a tool without duplicating the prefix or restarting the clock", async () => {
		const turn = response();
		turn.write("a", "thinking", "one", "append");
		turn.observations.report({ toolCallId: "call" });
		turn.write("a", "thinking", "two", "append");
		turn.write("a", "thinking", "onetwo!", "replace");
		turn.write("a", "text", "done", "append");
		turn.write("a", "thinking", "onetwo?", "replace");
		turn.finish("end_turn");
		const events = await collect(turn);
		expect(events.filter((e) => e.type === "thinking_start")).toHaveLength(2);
		expect(events.filter((e) => e.type === "thinking_end")).toHaveLength(2);
		expect(events.at(-1)).toMatchObject({
			type: "done",
			message: { content: [{ thinking: "one" }, { thinking: "two?" }, { text: "done" }] },
		});
	});

	it.each(["end_turn", "cancelled", "refusal"])("closes a final thought exactly once on %s", async (reason) => {
		const turn = response();
		turn.write("t", "thinking", "one", "append");
		turn.write("t", "thinking", " two", "append");
		turn.finish(reason);
		turn.finish(reason);
		const events = await collect(turn);
		expect(events.at(-2)).toMatchObject({ type: "thinking_end", content: "one two" });
		if (reason === "refusal") {
			expect(events.at(-1)).toMatchObject({
				type: "error",
				error: {
					retryable: false,
					errorMessage: "The agent declined to continue.",
					content: [{ thinking: "one two" }],
				},
			});
		}
		expect(events.filter((e) => e.type === "thinking_end")).toHaveLength(1);
	});

	it("leaves no empty thinking block when a snapshot is shorter than the closed prefix", async () => {
		const turn = response();
		turn.write("a", "thinking", "one two three", "append");
		turn.observations.report({ toolCallId: "call", name: "read" });
		turn.write("a", "thinking", "four", "append");
		turn.write("a", "thinking", "x", "replace");
		turn.write("a", "text", "done", "append");
		turn.finish("end_turn");
		const events = await collect(turn);
		expect(events.at(-1)).toMatchObject({
			type: "done",
			message: {
				content: [
					{ type: "thinking", thinking: "x" },
					{ type: "text", text: "done" },
				],
			},
		});
		expect((events.at(-1) as { message: { content: unknown[] } }).message.content).not.toContainEqual(
			expect.objectContaining({ type: "thinking", thinking: "" }),
		);
	});
});
