/** Project remote messages into Pi content. Remote tool activity is not a request to run a local tool. */
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type TextContent,
	type ThinkingContent,
} from "@earendil-works/pi-ai";

type Block = TextContent | ThinkingContent;

export class AcpResponse {
	readonly stream = createAssistantMessageEventStream();
	private readonly message: AssistantMessage;
	private readonly blocks = new Map<string, { block: Block; index: number }>();

	private settled = false;
	readonly remoteTool: () => void;
	readonly showUsage: (message?: string) => void;

	constructor(model: Model<Api>, remoteTool: () => void, showUsage: (message?: string) => void) {
		this.remoteTool = () => {
			if (!this.settled) remoteTool();
		};
		this.showUsage = (message) => {
			if (!this.settled) showUsage(message);
		};
		this.message = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			content: [],
			stopReason: "pending",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		this.stream.push({ type: "start", partial: this.message });
	}

	write(id: string, kind: Block["type"], text: string, mode: "append" | "replace"): void {
		if (this.settled) return;
		const partial = this.message;
		// Key entities by (type, id): a thought and an answer may share one messageId.
		const key = `${kind}:${id}`;
		let entry = this.blocks.get(key);
		if (!entry) {
			if (!text) return;
			const block: Block = kind === "thinking" ? { type: kind, thinking: "" } : { type: kind, text: "" };
			entry = { block, index: partial.content.length };
			this.blocks.set(key, entry);
			partial.content.push(block);
			this.stream.push({ type: `${kind}_start`, contentIndex: entry.index, partial });
		}
		const { block, index } = entry;
		if (kind !== block.type) throw new Error("ACP message changed kind");
		const before = block.type === "text" ? block.text : block.thinking;
		const after = mode === "append" ? before + text : text;
		if (after === before) return;
		if (block.type === "text") block.text = after;
		else block.thinking = after;
		// Full updates replace, not append. Pi renders the corrected partial on non-prefix edits.
		const delta = mode === "append" ? text : after.startsWith(before) ? after.slice(before.length) : "";
		this.stream.push({ type: `${kind}_delta`, contentIndex: index, delta, partial });
	}

	// A later snapshot can still replace a thought after the answer has started.
	private finishBlocks(): void {
		for (const { block, index } of this.blocks.values()) {
			const content = block.type === "text" ? block.text : block.thinking;
			this.stream.push({ type: `${block.type}_end`, contentIndex: index, content, partial: this.message });
		}
	}

	finish(stopReason: string | null | undefined): void {
		if (stopReason === "cancelled") {
			this.fail("Cancelled", true);
			return;
		}
		this.settled = true;
		// idle ends foreground work even when the stop reason is omitted, null, or unknown.
		this.finishBlocks();
		const reason = stopReason?.startsWith("max_") ? "length" : "stop";
		this.message.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.message });
		this.stream.end();
	}

	fail(error: unknown, aborted: boolean): void {
		this.settled = true;
		this.finishBlocks();
		const reason = aborted ? "aborted" : "error";
		this.message.stopReason = reason;
		this.message.retryable = false;
		this.message.errorMessage = error instanceof Error ? error.message : String(error);
		this.stream.push({ type: "error", reason, error: this.message });
		this.stream.end();
	}
}
