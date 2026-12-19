/** Outer ACP elicitation belongs to a live session or a pending setup request on this connection. */
import type { JsonRpcId, Stream } from "@agentclientprotocol/sdk";
import { CreateElicitationRequest, RequestError } from "@agentclientprotocol/sdk/unstable";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { webUrl } from "../../utils/web-url.ts";
import { type FormReply, showForm } from "./elicitation-form.ts";

const setupMethods = new Set([
	"initialize",
	"session/new",
	"session/resume",
	"session/set_config_option",
	"session/set_model",
]);

type UrlReply = { action: "accept" } | { action: "decline" } | { action: "cancel" };

export class AcpElicitation {
	readonly capabilities: { elicitation: { form: Record<string, never>; url?: Record<string, never> } };
	private readonly lifetime = new AbortController();
	private readonly setup = new Map<JsonRpcId, AbortController>();
	private readonly pendingUrls = new Map<string, AbortController>();
	private readonly ui: ExtensionUIContext;
	private readonly name: string;
	private readonly allowUrl: boolean;

	constructor(ui: ExtensionUIContext, name: string, allowUrl = true) {
		this.ui = ui;
		this.name = name;
		this.allowUrl = allowUrl;
		this.capabilities = { elicitation: { form: {}, ...(allowUrl && { url: {} }) } };
	}

	// SDK request() doesn't expose outgoing IDs. Observe the setup request/response IDs without changing any frames.
	track(stream: Stream): Stream {
		return {
			writable: new WritableStream({
				write: async (frame) => {
					if ("method" in frame) {
						if ("id" in frame && setupMethods.has(frame.method)) {
							this.setup.set(frame.id, new AbortController());
						} else if (
							frame.method === "$/cancel_request" &&
							frame.params &&
							typeof frame.params === "object" &&
							"requestId" in frame.params
						) {
							const id = frame.params.requestId;
							if (typeof id === "number" || typeof id === "string") this.completeSetup(id);
						}
					}
					const writer = stream.writable.getWriter();
					try {
						await writer.write(frame);
					} finally {
						writer.releaseLock();
					}
				},
			}),
			readable: stream.readable.pipeThrough(
				new TransformStream({
					transform: (frame, controller) => {
						if (!("method" in frame) && "id" in frame) this.completeSetup(frame.id);
						controller.enqueue(frame);
					},
				}),
			),
		};
	}

	private completeSetup(id: JsonRpcId): void {
		this.setup.get(id)?.abort();
		this.setup.delete(id);
	}

	async create(
		params: CreateElicitationRequest,
		currentSession: string | undefined,
		requestSignal: AbortSignal,
		sessionSignal?: AbortSignal,
	): Promise<FormReply | UrlReply> {
		const signals = [requestSignal, this.lifetime.signal];
		// The SDK has validated the flattened wire scope. Tool-call scope uses the same session lifetime.
		if ("sessionId" in params) {
			if (params.sessionId !== currentSession)
				throw RequestError.invalidParams(undefined, "Unknown elicitation session");
			if (sessionSignal) signals.push(sessionSignal);
		} else {
			const setup = this.setup.get(params.requestId);
			if (!setup) throw RequestError.invalidParams(undefined, "Unknown or completed elicitation request scope");
			signals.push(setup.signal);
		}
		const scope = AbortSignal.any(signals);
		if (CreateElicitationRequest.isForm(params))
			return showForm(this.ui, this.name, params.message, params.requestedSchema, scope);
		if (this.allowUrl && CreateElicitationRequest.isUrl(params))
			return this.url(params.elicitationId, params.url, params.message, scope);
		throw RequestError.invalidParams(undefined, "Unsupported ACP elicitation mode");
	}

	private async url(id: string, value: string, message: string, scope: AbortSignal): Promise<UrlReply> {
		const url = webUrl(value);
		if (!url) throw RequestError.invalidParams(undefined, "ACP elicitation requires an HTTP(S) URL");
		if (scope.aborted) return { action: "cancel" };
		if (this.pendingUrls.has(id)) throw RequestError.invalidParams(undefined, "Duplicate ACP elicitation ID");
		const controller = new AbortController();
		this.pendingUrls.set(id, controller);
		const signal = AbortSignal.any([scope, controller.signal]);
		const remove = () => {
			if (this.pendingUrls.get(id) === controller) this.pendingUrls.delete(id);
		};
		signal.addEventListener("abort", remove, { once: true });
		const title = [`ACP URL · ${this.name}`, message, url].map(replaceControlCharacters).join("\n");
		const accept = "Accept (opened URL)";
		let accepted = false;
		try {
			const selected = await raceWithAbortSignal(
				this.ui.select(title, [accept, "Decline", "Cancel"], { signal }),
				signal,
			);
			if (signal.aborted) return { action: "cancel" };
			if (selected === "Decline") return { action: "decline" };
			accepted = selected === accept;
			return { action: accepted ? "accept" : "cancel" };
		} catch (error) {
			if (signal.aborted) return { action: "cancel" };
			throw error;
		} finally {
			// Accept confirms that the user opened the URL, not that the external interaction finished.
			if (!accepted) {
				signal.removeEventListener("abort", remove);
				remove();
			}
		}
	}

	complete(id: string): void {
		const controller = this.pendingUrls.get(id);
		if (!controller) return;
		this.pendingUrls.delete(id);
		controller.abort();
		this.ui.notify(`ACP URL elicitation completed · ${replaceControlCharacters(this.name)}`, "info");
	}

	close(): void {
		this.lifetime.abort();
		this.setup.clear();
		this.pendingUrls.clear();
	}
}
