/** Outer ACP form requests belong to a live session or a pending setup request on this connection. */
import type { JsonRpcId, Stream } from "@agentclientprotocol/sdk";
import { CreateElicitationRequest, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { type FormReply, showForm } from "./elicitation-form.ts";

const setupMethods = new Set([
	"initialize",
	"session/new",
	"session/resume",
	"session/set_config_option",
	"session/set_model",
]);

export class AcpElicitation {
	readonly capabilities = { elicitation: { form: {} } };
	private readonly lifetime = new AbortController();
	private readonly setup = new Map<JsonRpcId, AbortController>();
	private readonly ui: ExtensionUIContext;
	private readonly name: string;

	constructor(ui: ExtensionUIContext, name: string) {
		this.ui = ui;
		this.name = name;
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
	): Promise<FormReply> {
		if (!CreateElicitationRequest.isForm(params))
			throw RequestError.invalidParams(undefined, "Pi supports ACP form elicitation only");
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
		return showForm(this.ui, this.name, params.message, params.requestedSchema, AbortSignal.any(signals));
	}

	close(): void {
		this.lifetime.abort();
		this.setup.clear();
	}
}
