import { homedir } from "node:os";
import type { ObservedToolCall } from "@earendil-works/pi-ai";
import { Container, getKeybindings, setKeybindings, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ObservedTools } from "../src/modes/interactive/components/observed-tools.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function fixture() {
	const chat = new Container();
	const tools = new ObservedTools();
	function show(tool: Partial<ObservedToolCall>, live = true) {
		tools.show(chat, { id: "1", key: "k", revision: 1, status: "completed", ...tool }, live);
	}
	function lines(width = 80) {
		const output = chat.render(width);
		for (const line of output) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(line).not.toMatch(/\x1b\[(?:48;|7m)/);
		}
		return output.map((line) => stripAnsi(line).trim());
	}
	return { chat, tools, show, lines };
}

describe("structured tool output", () => {
	const previous = getKeybindings();
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});
	afterAll(() => setKeybindings(previous));

	it("renders JSON that carries no text field as pretty-printed lines", () => {
		const { show, lines } = fixture();
		const output = { result: { a: [1, { b: "c" }] } };
		show({ name: "fetch", kind: "other", output });
		expect(lines()).toEqual([
			"fetch",
			...JSON.stringify(output, null, 2)
				.split("\n")
				.map((line) => line.trim()),
		]);
	});

	it("renders an empty object and scalar results instead of nothing", () => {
		const first = fixture();
		first.show({ name: "probe", kind: "other", output: {} });
		expect(first.lines()).toEqual(["probe", "{}"]);
		const second = fixture();
		second.show({ name: "probe", kind: "other", output: true });
		expect(second.lines()).toEqual(["probe", "true"]);
	});

	it("keeps a command result shape out of the JSON fallback", () => {
		const { show, lines } = fixture();
		show({ name: "run", kind: "execute", title: "true", output: { exit_code: 0, stdout: "" } });
		expect(lines()).toEqual(["$ true"]);
	});

	it("collapses a long structured output behind expansion and fits the width", () => {
		const { tools, show, lines } = fixture();
		const output = { result: { deep: "z".repeat(4000), note: "end" } };
		show({ name: "fetch", kind: "other", output });
		const collapsed = lines();
		expect(collapsed).toHaveLength(12);
		expect(collapsed[1]).toMatch(/^\.\.\. \(\d+ earlier lines, ctrl\+o to expand\)$/);
		tools.setExpanded(true);
		const expanded = lines();
		// The long value wraps; expansion shows every wrapped row and drops the hint.
		const hidden = Number(/\((\d+) earlier lines/.exec(collapsed[1])?.[1]);
		expect(expanded).toHaveLength(collapsed.length - 1 + hidden);
		expect(expanded.some((line) => line.includes("end"))).toBe(true);
		expect(expanded.some((line) => line.includes("earlier lines"))).toBe(false);
	});

	it("handles unserializable objects safely and strips format characters from JSON output", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const nullProto = Object.create(null) as Record<string, unknown>;
		nullProto.self = nullProto;

		for (const output of [
			circular,
			{ count: 42n },
			{
				toJSON() {
					throw new Error("boom");
				},
			},
			nullProto,
		]) {
			const { show, lines } = fixture();
			expect(() => show({ name: "inspect", kind: "other", output })).not.toThrow();
			expect(lines().length).toBeGreaterThan(1);
		}

		const { show, lines } = fixture();
		show({ name: "inspect", kind: "other", output: { note: "safe\u202etext" } });
		const rendered = lines();
		expect(rendered.join("\n")).not.toContain("\u202e");
		expect(rendered.join("\n")).toContain('"note": "safetext"');
	});
});

describe("observed tools", () => {
	const previous = getKeybindings();
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});
	afterAll(() => setKeybindings(previous));

	it("renders a sanitized command and one copy of the ACP text with real line breaks", () => {
		const { show, lines } = fixture();
		const stdout = "first\r\n\x1b[31msecond\x1b[0m\u202e\x07\r\n";
		show({
			kind: "execute",
			name: "run_command",
			input: { CommandLine: "echo\x1b[2J result", toolSummary: "check" },
			content: [{ type: "content", content: { type: "text", text: stdout } }],
			output: { stdout, output: stdout, exit_code: 2 },
		});
		const output = lines();
		expect(output[0]).toContain("$ echo result");
		expect(output[0]).toContain("check");
		expect(output.slice(1, 3)).toEqual(["first", "second"]);
		expect(output.join(" ")).toMatch(/exit.*2/);
		expect(output.join(" ").match(/second/g)).toHaveLength(1);
		expect(output.join(" ")).not.toMatch(/stdout|content|\\r|\\n|\x07|\u202e/);
	});

	it("handles terminal references, distinct stderr and errors without echoing stdout", () => {
		const { show, lines } = fixture();
		show({
			input: { cmd: "test" },
			content: [{ type: "terminal", terminalId: "term" }],
			output: { output: "ok\n", stdout: "ok", stderr: "warning\r\n" },
			error: "warning",
			status: "failed",
		});
		const text = lines().join("\n");
		expect(text).toContain("$ test");
		expect(text).toContain("term");
		expect(text).toContain("failed");
		expect(text.match(/warning/g)).toHaveLength(1);
		expect(text.match(/ok/g)).toHaveLength(1);
	});

	it("uses short locations, line ranges and inline diffs, including streamed patches", () => {
		const { show, lines } = fixture();
		const path = `${homedir()}/demo.ts`;
		show({
			kind: "edit",
			locations: [{ path, line: 3, endLine: 5 }],
			content: [{ type: "diff", path, oldText: "same\nold\n", newText: "same\nnew\n" }],
			output: "duplicate envelope",
		});
		expect(lines()[0]).toContain("edit ~/demo.ts:3-5");
		expect(
			lines()
				.join(" ")
				.match(/demo\.ts/g),
		).toHaveLength(1);
		expect(lines().join("\n")).toMatch(/- old\n\+ new/);
		expect(lines().join("")).not.toContain("duplicate envelope");
		show({ kind: "read", input: { file_path: path, offset: 8, limit: 2 } });
		expect(lines()[0]).toContain("read ~/demo.ts:8-9");
		show({
			kind: "edit",
			content: [{ type: "diff", changes: [{ path }], patch: { format: "git_patch", text: "-a\n+b" } }],
		});
		expect(lines().join("\n")).toContain("-a\n+b");
	});

	it("shows the changed lines of a long file and still renders output for metadata-only content", () => {
		const suffix = "\nunchanged".repeat(40);
		const { show, lines } = fixture();
		show({
			kind: "edit",
			input: { Path: "app.ts" },
			content: [{ type: "diff", path: "app.ts", oldText: `old${suffix}`, newText: `new${suffix}` }],
		});
		expect(lines()).toEqual(["edit app.ts", "- old", "+ new"]);
		show({ name: "check", output: { error: { message: "bad path" } }, content: [{ type: "other" }] });
		expect(lines()).toContain("bad path");
		show({ name: "check", output: { stdout: "one\ntwo", stderr: "two", output: "one\ntwo" } });
		expect(lines()).toEqual(["check", "one", "two"]);
	});

	it("shows a live cancel command only for active views, not replay", () => {
		const { show, lines } = fixture();
		const tool = { title: "Check\x1b[2J", cancellable: true, status: "in_progress" };
		show(tool);
		expect(lines().join(" ")).toContain("running");
		expect(lines()).toContain("/acpx-cancel k");
		show({ ...tool, status: "pending" }, false);
		expect(lines().join(" ")).toContain("pending");
		expect(lines().join(" ")).not.toContain("cancel");
	});

	it("counts wrapped lines, keeps the last ten, expands existing and new reports and collapses again", () => {
		const { tools, show, lines } = fixture();
		const rows = Array.from({ length: 14 }, (_, i) => `line ${i}`);
		show({ input: { command: "show" }, output: `${rows.join("\r\n")}\r\n` });
		expect(lines()).toEqual(["$ show", "... (4 earlier lines, ctrl+o to expand)", ...rows.slice(-10)]);
		tools.setExpanded(true);
		expect(lines()).toEqual(["$ show", ...rows]);
		show({ key: "next", output: rows.join("\n") });
		expect(lines(120).filter((line) => line === "line 0")).toHaveLength(2);
		tools.setExpanded(false);
		expect(lines().filter((line) => line.includes("earlier lines"))).toHaveLength(2);
		show({ output: "x".repeat(1200) });
		expect(lines(80).filter((line) => line.includes("earlier lines"))).toHaveLength(2);
	});

	it("only claims plain left clicks on the disclosure, without asking for focus", () => {
		const { chat, show, lines } = fixture();
		show({ output: Array.from({ length: 11 }, (_, i) => String(i)).join("\n") });
		const y = lines().findIndex((l) => l.includes("earlier lines"));
		const event: TuiMouseEvent = {
			type: "press",
			button: "left",
			x: 4,
			y,
			screenX: 4,
			screenY: y,
			width: 80,
			height: 12,
			ctrl: false,
			alt: false,
			shift: false,
		};
		expect(chat.handleMouse({ ...event, shift: true })).toBeUndefined();
		expect(chat.handleMouse({ ...event, x: 0 })).toBeUndefined();
		expect(chat.handleMouse({ ...event, y: y + 1 })).toBeUndefined();
		expect(chat.handleMouse(event)).toMatchObject({ handled: true, render: false });
		const result = chat.handleMouse({ ...event, type: "click" });
		expect(result).toMatchObject({ handled: true, render: true });
		expect(result?.focus).not.toBe(true);
		expect(lines()).toContain("0");
	});

	it("removes a row on late linkage, leaving only a compact failure if needed", () => {
		const { chat, tools, show } = fixture();
		const parent = new Container();
		tools.attach("local", parent);
		show({ name: "bash", output: "shell" });
		expect(chat.children).toHaveLength(1);
		for (const status of ["pending", "in_progress", "completed", "failed"]) {
			show({ localCallId: "local", status, output: "shell" });
			expect(chat.children).toHaveLength(0);
			expect(parent.children).toHaveLength(0);
		}
		show({ localCallId: "local", status: "failed", error: "access denied", output: "shell" });
		expect(parent.render(80)).toHaveLength(1);
		expect(stripAnsi(parent.render(80).join(""))).toContain("access denied");
		expect(parent.render(80).join("")).not.toMatch(/shell|Linked report/);
		show({ localCallId: "local", status: "completed" });
		expect(parent.children).toHaveLength(0);
		show({ localCallId: "local", error: `remote declined\n${"x".repeat(300)}` });
		expect(parent.render(80)).toHaveLength(1);
		expect(stripAnsi(parent.render(80)[0])).toContain("remote declined");
	});
});
