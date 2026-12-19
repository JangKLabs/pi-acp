/** A reported action is data. Do not pass it to a same-named local tool renderer. */
import type { ObservedToolCall } from "@earendil-works/pi-ai";
import { type Container, Text } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

function plain(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? "\n" : `\\u{${c.codePointAt(0)!.toString(16)}}`));
}

export class ObservedTools {
	private readonly local = new Map<string, Container>();
	private readonly rows = new Map<string, { parent: Container; view: Text; localCallId?: string }>();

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
		const parent = (tool.localCallId ? this.local.get(tool.localCallId) : undefined) ?? chat;
		const prior = this.rows.get(tool.key);
		const view = prior?.view ?? new Text("", 1, 0);
		if (parent !== prior?.parent) {
			prior?.parent.removeChild(view);
			parent.addChild(view);
		}
		this.rows.set(tool.key, { parent, view, localCallId: tool.localCallId });
		const { name, title, status, kind, input, output, content, locations, error, mcp } = tool;
		const header = [
			tool.localCallId ? "Linked report" : "Observed",
			name ?? kind ?? "tool",
			title,
			status ?? "pending",
		]
			.filter(Boolean)
			.join(" · ");
		const lines = [theme.fg(status === "failed" ? "error" : "accent", plain(header).replaceAll("\n", " "))];
		for (const [label, value] of Object.entries({ input, output, error, locations, content, mcp })) {
			if (value === undefined) continue;
			lines.push(theme.fg("muted", `${label}  `) + plain(JSON.stringify(value)));
		}
		if (live && tool.cancellable) lines.push(theme.fg("dim", `/acpx-cancel ${tool.key}`));
		view.setText(lines.join("\n"));
	}
}
