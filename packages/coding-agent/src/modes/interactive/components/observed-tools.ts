/** A reported action is data. Do not pass it to a same-named local tool renderer. */
import type { ObservedToolCall } from "@earendil-works/pi-ai";
import { type Container, Text, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { diffLines } from "diff";
import { stripAnsi } from "../../../utils/ansi.ts";
import { shortenHomePath } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";

// Input, locations, content and output are opaque wire values, including on replay.
function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function plain(value: unknown): string {
	if (typeof value !== "string") return "";
	return stripAnsi(value)
		.replace(/\r\n?/g, "\n")
		.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : c === "\t" ? "   " : ""));
}

function label(value: unknown): string {
	return plain(value).replaceAll("\n", " ").trim();
}

function serialize(value: unknown): string {
	try {
		return plain(JSON.stringify(value, null, 2));
	} catch {
		try {
			return plain(String(value)) || "[unserializable output]";
		} catch {
			return "[unserializable output]";
		}
	}
}

function action(tool: ObservedToolCall, input: Record<string, unknown>, path: string): string {
	const command = label(input.CommandLine) || label(input.command) || label(input.cmd);
	const title = label(tool.title) || label(tool.name) || label(tool.kind) || "tool";
	if (command || tool.kind === "execute") {
		const cmd = command || label(tool.input) || title;
		const summary = label(input.toolSummary) || label(input.description);
		return (
			theme.fg("toolTitle", theme.bold(`$ ${cmd}`)) +
			(summary && summary !== cmd ? theme.fg("dim", ` · ${summary}`) : "")
		);
	}

	const location = fields(tool.locations?.[0]);
	if (!path) return theme.fg("toolTitle", theme.bold(title));
	const name = tool.kind && tool.kind !== "other" ? label(tool.kind) : label(tool.name) || title;
	const start = location.line ?? location.startLine ?? input.startLine ?? input.line ?? input.offset;
	const end =
		location.endLine ??
		input.endLine ??
		(typeof start === "number" && typeof input.limit === "number" ? start + input.limit - 1 : undefined);
	const range =
		typeof start === "number" && start > 0
			? `:${start}${typeof end === "number" && end > start ? `-${end}` : ""}`
			: "";
	return `${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("accent", shortenHomePath(path) + range)}`;
}

function diff(block: Record<string, unknown>, headerPath: string): string {
	const path = label(block.path);
	const paths = Array.isArray(block.changes) ? block.changes.map((change) => label(fields(change).path)) : [path];
	const lines = paths.filter((p) => p && p !== headerPath).map((p) => theme.fg("accent", shortenHomePath(p)));
	const patch = plain(fields(block.patch).text);
	if (patch) {
		for (const line of patch.trimEnd().split("\n")) {
			lines.push(
				theme.fg(
					line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext",
					line,
				),
			);
		}
	} else if (typeof block.newText === "string" || typeof block.oldText === "string") {
		const before = plain(block.oldText);
		const after = plain(block.newText);
		// Bound comparison work for a large, entirely rewritten file.
		const changes = diffLines(before, after, { maxEditLength: 512 }) ?? [
			{ removed: true, added: false, value: before },
			{ removed: false, added: true, value: after },
		];
		for (const part of changes) {
			if (!part.value || (!part.added && !part.removed)) continue;
			const prefix = part.added ? "+ " : "- ";
			const color = part.added ? "toolDiffAdded" : "toolDiffRemoved";
			for (const line of part.value.replace(/\n$/, "").split("\n")) lines.push(theme.fg(color, prefix + line));
		}
	}
	return lines.join("\n");
}

function report(tool: ObservedToolCall, live: boolean) {
	const input = fields(tool.input);
	const path =
		label(fields(tool.locations?.[0]).path) || label(input.Path) || label(input.file_path) || label(input.path);
	const output = fields(tool.output);
	const body: string[] = [];
	const seen = new Set<string>();
	function duplicate(text: string) {
		return seen.has(text) || [...seen].some((existing) => `\n${existing}\n`.includes(`\n${text}\n`));
	}
	function append(value: string) {
		const text = value.trimEnd();
		if (!text || seen.has(text)) return;
		seen.add(text);
		body.push(theme.fg("toolOutput", text));
	}
	let hasDiff = false;
	for (const raw of tool.content ?? []) {
		const block = fields(raw);
		if (block.type === "terminal") {
			body.push(theme.fg("dim", `terminal ${label(block.terminalId)}`));
		} else if (block.type === "diff") {
			const patch = diff(block, path);
			if (patch) body.push(patch);
			hasDiff ||= !!patch;
		} else {
			append(plain(fields(block.content).text ?? block.text ?? raw));
		}
	}
	if (!hasDiff && !seen.size) {
		// These are alternative representations of the same command result.
		const text = plain(tool.output) || plain(output.output) || plain(output.stdout) || plain(output.text);
		if (text) append(text);
		// A structured result without a text field is still the tool's answer.
		else if (tool.output !== null && typeof tool.output === "object" && !COMMAND_KEYS.some((k) => k in output)) {
			append(serialize(tool.output));
		} else if (typeof tool.output === "boolean" || typeof tool.output === "number") {
			append(JSON.stringify(tool.output));
		}
	}
	const stderr = plain(output.stderr).trimEnd();
	if (stderr && !duplicate(stderr)) append(stderr);
	const error = (plain(tool.error) || plain(output.error) || plain(fields(output.error).message)).trimEnd();
	const exit = output.exit_code ?? output.exitCode;
	const failed = tool.status === "failed" || !!error || (typeof exit === "number" && exit !== 0);
	const status = failed ? "failed" : tool.status === "in_progress" ? "running" : label(tool.status) || "pending";
	let header = action(tool, input, path);
	if (status !== "completed") header += theme.fg(failed ? "error" : "muted", ` · ${status}`);
	const footer: string[] = [];
	if (error && !duplicate(error)) body.push(theme.fg("error", error));
	if (typeof exit === "number" && exit !== 0) footer.push(theme.fg("error", `exit code ${exit}`));
	if (live && tool.cancellable) footer.push(theme.fg("dim", `/acpx-cancel ${label(tool.key)}`));
	return { header, body: body.join("\n"), footer: footer.join("\n") };
}

const previewLines = 10;
// Keys of the command result shape, whose fields are rendered one by one.
const COMMAND_KEYS = ["output", "stdout", "stderr", "text", "error", "exit_code", "exitCode"] as const;

class ReportView {
	private readonly header = new Text("", 1, 0);
	private readonly body = new Text("", 1, 0);
	private readonly footer = new Text("", 1, 0);
	private note?: string;
	private cache?: { width: number; expanded: boolean; lines: readonly string[] };
	private toggleRow = -1;
	private toggleWidth = 0;
	expanded = false;

	update(tool: ObservedToolCall, live: boolean): void {
		this.cache = undefined;
		this.note = tool.localCallId ? label(tool.error) || "Reported tool failed" : undefined;
		if (this.note) return;
		const { header, body, footer } = report(tool, live);
		this.header.setText(header);
		this.body.setText(body);
		this.footer.setText(footer);
	}

	invalidate(): void {
		this.cache = undefined;
		this.header.invalidate();
		this.body.invalidate();
		this.footer.invalidate();
	}

	render(width: number): readonly string[] {
		if (this.cache?.width === width && this.cache.expanded === this.expanded) return this.cache.lines;
		const lines = this.layout(width);
		this.cache = { width, expanded: this.expanded, lines };
		return lines;
	}

	private layout(width: number): readonly string[] {
		this.toggleRow = -1;
		if (this.note) return [truncateToWidth(` ${theme.fg("error", this.note)}`, width)];
		const header = this.header.render(width);
		const body = this.body.render(width);
		const footer = this.footer.render(width);
		const hidden = body.length - previewLines;
		if (hidden <= 0) return [...header, ...body, ...footer];
		if (this.expanded) {
			this.toggleRow = 0;
			this.toggleWidth = visibleWidth(stripAnsi(header[0]).trimEnd());
			return [...header, ...body, ...footer];
		}
		const hint = truncateToWidth(
			theme.fg("muted", ` ... (${hidden} earlier lines, `) +
				keyHint("app.tools.expand", "to expand") +
				theme.fg("muted", ")"),
			width,
		);
		this.toggleRow = header.length;
		this.toggleWidth = visibleWidth(hint);
		return [...header, hint, ...body.slice(-previewLines), ...footer];
	}

	handleMouse(event: TuiMouseEvent) {
		if (
			event.button !== "left" ||
			event.ctrl ||
			event.shift ||
			event.alt ||
			event.y !== this.toggleRow ||
			event.x < 1 ||
			event.x >= this.toggleWidth
		) {
			return;
		}
		if (event.type === "press") return { handled: true, render: false };
		if (event.type === "click") {
			this.expanded = !this.expanded;
			return { handled: true, render: true };
		}
	}
}

export class ObservedTools {
	private readonly local = new Map<string, Container>();
	private readonly rows = new Map<string, { parent: Container; view: ReportView; localCallId?: string }>();
	private expanded = false;

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const { view } of this.rows.values()) view.expanded = expanded;
	}

	clear(): void {
		this.local.clear();
		this.rows.clear();
	}

	attach(id: string, parent: Container): void {
		this.local.set(id, parent);
		for (const row of this.rows.values()) {
			if (row.localCallId !== id || row.parent === parent) continue;
			row.parent.removeChild(row.view);
			parent.addChild(row.view);
			row.parent = parent;
		}
	}

	show(chat: Container, tool: ObservedToolCall, live = true): void {
		const prior = this.rows.get(tool.key);
		if (tool.localCallId && tool.status !== "failed" && !label(tool.error)) {
			prior?.parent.removeChild(prior.view);
			this.rows.delete(tool.key);
			return;
		}
		const parent = (tool.localCallId ? this.local.get(tool.localCallId) : undefined) ?? chat;
		const view = prior?.view ?? new ReportView();
		if (!prior) view.expanded = this.expanded;
		if (parent !== prior?.parent) {
			prior?.parent.removeChild(view);
			parent.addChild(view);
		}
		this.rows.set(tool.key, { parent, view, localCallId: tool.localCallId });
		view.update(tool, live);
	}
}
