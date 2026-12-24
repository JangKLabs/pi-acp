import { StringDecoder } from "node:string_decoder";
import {
	type AuthStatusUpdateNotification,
	PlanUpdateContent,
	type QuotaStatusUpdateNotification,
	SessionUpdate,
	type StateUpdate,
	type SubagentUpdate,
	type TerminalExitStatus,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";

const tailLength = 2048;
const widgetRows = 8;
export const compact = (text: string): string => truncateToWidth(replaceControlCharacters(text).trim(), 100);

type Notify = (message: string) => void;
type Severity = NonNullable<Parameters<ExtensionUIContext["notify"]>[1]>;
function showNotice(ui: ExtensionUIContext | undefined, notify: Notify | undefined, message: string, type: Severity) {
	if (ui) ui.notify(message, type);
	else notify?.(message);
}

type Subagent = Pick<SubagentUpdate, "title" | "description" | "state">;
type Terminal = {
	command?: string | null;
	decoder: StringDecoder;
	tail: string;
	exitStatus?: TerminalExitStatus | null;
	cancellable: boolean;
};

/** Primary-session UI only. Its updates don't participate in prompt insertion or settlement. */
export class SessionProjections {
	private readonly plans = new Map<string, string[]>();
	private readonly subagents = new Map<string, Subagent>();
	private readonly terminals = new Map<string, Terminal>();
	/** Compactions of the donor: when each began, or that it is over. */
	private readonly compactions = new Map<string, number | "over">();
	private clock?: NodeJS.Timeout;
	private asked = false;
	/** One the donor started by itself has ended, and nobody has said so yet. */
	private untold = false;
	private readonly widgets = new Set<string>();
	private titled = false;
	private readonly ui?: ExtensionUIContext;
	private readonly notify?: Notify;

	constructor(ui?: ExtensionUIContext, notify?: Notify) {
		this.ui = ui;
		this.notify = notify;
	}

	/** `asked`: Pi itself is waiting for a compaction it asked the donor for. */
	receive(event: SessionUpdate, asked = false): boolean {
		this.asked = asked;
		if (this.untold && !SessionUpdate.isCompactionUpdate(event)) {
			this.untold = false;
			// Roger's own notice follows at once and has the sizes. Other donors say nothing.
			if (!SessionUpdate.isNotice(event)) showNotice(this.ui, this.notify, "Context compacted", "info");
		}
		if (SessionUpdate.isPlanUpdate(event)) {
			const plan = event.plan;
			if (PlanUpdateContent.isItems(plan)) {
				this.plans.set(
					plan.planId,
					plan.entries.map(({ status, content }) => {
						const box =
							status === "completed" ? "x" : status === "in_progress" ? "~" : status === "cancelled" ? "-" : " ";
						return `[${box}] ${content}`;
					}),
				);
			} else if (PlanUpdateContent.isMarkdown(plan)) {
				this.plans.set(
					plan.planId,
					plan.content.split(/\r?\n/).filter((line) => line.trim()),
				);
			} else this.plans.delete(plan.planId);
			this.renderPlans();
		} else if (SessionUpdate.isPlanRemoved(event)) {
			this.plans.delete(event.planId);
			this.renderPlans();
		} else if (SessionUpdate.isSubagentUpdate(event)) {
			const child = this.subagents.get(event.sessionId) ?? {};
			if (event.title !== undefined) child.title = event.title;
			if (event.description !== undefined) child.description = event.description;
			if (event.state !== undefined) child.state = event.state;
			this.subagents.set(event.sessionId, child);
			this.renderSubagents();
		} else if (SessionUpdate.isTerminalUpdate(event)) {
			const terminal = this.terminal(event.terminalId);
			if (event.command !== undefined) terminal.command = event.command;
			if (event.output !== undefined) {
				terminal.decoder = new StringDecoder("utf8");
				terminal.tail = "";
				if (event.output) this.appendTerminal(terminal, event.output.data);
			}
			if (event.exitStatus !== undefined) terminal.exitStatus = event.exitStatus;
			if (event.capabilities !== undefined) terminal.cancellable = !!event.capabilities?.cancel;
			if (terminal.exitStatus) terminal.cancellable = false;
			this.renderTerminals();
		} else if (SessionUpdate.isTerminalOutputChunk(event)) {
			this.appendTerminal(this.terminal(event.terminalId), event.data);
			this.renderTerminals();
		} else if (SessionUpdate.isNotice(event)) {
			const { title, description, severity } = event;
			const message =
				replaceControlCharacters(title) + (description ? `\n${replaceControlCharacters(description)}` : "");
			showNotice(this.ui, this.notify, message, severity === "error" || severity === "warning" ? severity : "info");
		} else if (SessionUpdate.isCompactionUpdate(event)) {
			const { compactionId: id, status, error } = event;
			const over = !!error || (!!status && status !== "in_progress");
			if (!over) this.compacting(id);
			else if (this.compactions.get(id) !== "over") {
				this.compactions.set(id, "over");
				this.renderCompactions();
				// Pi tells the end of a compaction it asked for itself.
				if (asked) return true;
				if (error || status === "failed")
					showNotice(this.ui, this.notify, `Compaction failed${error ? `: ${compact(error)}` : ""}`, "error");
				else this.untold = status === "completed";
			}
		} else if (SessionUpdate.isCompactionSummaryChunk(event)) {
			this.compacting(event.compactionId);
		} else if (SessionUpdate.isSessionInfoUpdate(event)) {
			const title = typeof event.title === "string" ? compact(event.title) : "";
			if (title && this.ui) {
				this.ui.setTitle(title);
				this.titled = true;
			}
		} else return false;
		return true;
	}

	childState(id: string, state: StateUpdate): void {
		const child = this.subagents.get(id);
		if (!child) return;
		child.state = state;
		this.renderSubagents();
	}

	cancellableTerminal(id: string): boolean {
		return this.terminals.get(id)?.cancellable === true;
	}

	cancellableTerminals(): { key: string; label: string }[] {
		return [...this.terminals]
			.filter(([, terminal]) => terminal.cancellable)
			.map(([key, terminal]) => ({ key, label: [terminal.command || "terminal", key].join(" · ") }));
	}

	stop(): void {
		for (const widget of this.widgets) this.ui?.setWidget(widget, undefined);
		this.widgets.clear();
		clearTimeout(this.clock);
		if (this.titled) this.ui?.setTitle("");
		this.plans.clear();
		this.subagents.clear();
		this.terminals.clear();
		this.compactions.clear();
	}

	private widget(name: string, rows: string[]): void {
		if (!this.ui) return;
		if (rows.length) {
			this.widgets.add(name);
			const visible = rows.slice(0, widgetRows).map(compact);
			if (rows.length > widgetRows) visible.push(`… +${rows.length - widgetRows}`);
			this.ui.setWidget(name, visible);
		} else if (this.widgets.delete(name)) this.ui.setWidget(name, undefined);
	}

	private renderPlans(): void {
		this.widget("acp-plan", [...this.plans.values()].flat());
	}

	private renderSubagents(): void {
		this.widget(
			"acp-subagents",
			Array.from(this.subagents, ([id, child]) => {
				const name = child.title || id;
				return `${name}${child.state ? ` · ${child.state.state}` : ""}${child.description ? ` · ${child.description}` : ""}`;
			}),
		);
	}

	private terminal(id: string): Terminal {
		let terminal = this.terminals.get(id);
		if (!terminal) {
			terminal = { decoder: new StringDecoder("utf8"), tail: "", cancellable: false };
			this.terminals.set(id, terminal);
		}
		return terminal;
	}

	private appendTerminal(terminal: Terminal, data: string): void {
		terminal.tail = (terminal.tail + terminal.decoder.write(Buffer.from(data, "base64"))).slice(-tailLength);
	}

	private renderTerminals(): void {
		this.widget(
			"acp-terminals",
			Array.from(this.terminals, ([id, terminal]) => {
				const { command, exitStatus, cancellable, tail } = terminal;
				const result = exitStatus?.exitCode ?? exitStatus?.signal;
				const state = exitStatus
					? `exited${result == null ? "" : ` (${result})`}`
					: cancellable
						? "running · cancellable"
						: "open";
				const output = tail.trimEnd().split(/\r?\n/).at(-1)?.slice(-64);
				return `${id}${command ? ` · ${compact(command).slice(0, 32)}` : ""} · ${state}${output ? ` · ${output}` : ""}`;
			}),
		);
	}

	private compacting(id: string): void {
		if (this.compactions.has(id)) return;
		this.compactions.set(id, Date.now());
		this.renderCompactions();
	}

	/** One plain line while the donor compacts by itself. For one that Pi asked for, Pi has its own. */
	private renderCompactions(): void {
		clearTimeout(this.clock);
		const began = this.asked ? [] : [...this.compactions.values()].filter((at) => at !== "over");
		const seconds = Math.floor((Date.now() - Math.min(...began)) / 1000);
		this.widget("acp-compaction", began.length ? [`Compacting context…${seconds ? ` ${seconds}s` : ""}`] : []);
		if (!began.length || !this.ui) return;
		this.clock = setTimeout(() => this.renderCompactions(), 1000);
		this.clock.unref();
	}
}

/** Status snapshots are connection-wide, but a summary process doesn't own any host status. */
export class ConnectionProjections {
	private authState?: string;
	private quotaVisible = false;
	private readonly ui?: ExtensionUIContext;
	private readonly notify?: Notify;

	constructor(ui?: ExtensionUIContext, notify?: Notify) {
		this.ui = ui;
		this.notify = notify;
	}

	auth({ state }: AuthStatusUpdateNotification): void {
		const label = state === "unauthenticated" ? "login required" : state === "not_required" ? "not required" : state;
		this.ui?.setStatus("acp-auth", compact(`ACPx auth: ${label}`));
		if (state === "unauthenticated" && this.authState !== state)
			showNotice(this.ui, this.notify, "ACPx login required", "warning");
		this.authState = state;
	}

	quota({ pools }: QuotaStatusUpdateNotification): void {
		const labels = pools.slice(0, 3).map(({ poolId, label, state, meters }) => {
			const usage = meters.find((meter) => meter.usedPercent != null)?.usedPercent;
			const availability =
				state && state !== "available" ? (state === "exhausted" ? state : "unavailable") : undefined;
			return [label || poolId, availability, usage == null ? undefined : `${usage}% used`].filter(Boolean).join(" ");
		});
		if (labels.length) this.ui?.setStatus("acp-quota", compact(`ACPx quota: ${labels.join(" · ")}`));
		else if (this.quotaVisible) this.ui?.setStatus("acp-quota", undefined);
		this.quotaVisible = !!labels.length;
	}

	close(): void {
		if (this.authState !== undefined) this.ui?.setStatus("acp-auth", undefined);
		if (this.quotaVisible) this.ui?.setStatus("acp-quota", undefined);
		this.authState = undefined;
		this.quotaVisible = false;
	}
}
