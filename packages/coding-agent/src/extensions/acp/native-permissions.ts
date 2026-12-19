/** Present untrusted permission text as data, not terminal controls or Pi commands. */
import type {
	RequestPermissionRequest,
	RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";

const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const previousPage = "Previous page";
const nextPage = "Next page";
const pageSize = 320;
function quoted(value: unknown): string {
	return JSON.stringify(value).replace(/[^ -~]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export class AcpNativePermissions {
	private readonly ui: Pick<ExtensionUIContext, "select">;
	private readonly route: string;
	constructor(ui: Pick<ExtensionUIContext, "select">, route: string) {
		this.ui = ui;
		this.route = route;
	}
	async review(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
		const { options, subject, title, description } = params;
		if (signal.aborted || !options.length || new Set(options.map((o) => o.optionId)).size !== options.length)
			return cancelled;
		const shown = quoted({ title, description, subject });
		const total = Math.ceil(shown.length / pageSize);
		const labels = options.map((o) => `${quoted(o.kind).slice(1, -1)}: ${quoted(o.name)} [${quoted(o.optionId)}]`);
		let page = 0;
		try {
			while (!signal.aborted) {
				const choices = ["Cancel", ...(page === total - 1 ? labels : [nextPage])];
				if (page > 0) choices.push(previousPage);
				const heading = `ACP2 ${quoted(this.route)} · permission (${page + 1}/${total})`;
				const answer = await raceWithAbortSignal(
					this.ui.select(`${heading}\n${shown.slice(page * pageSize, (page + 1) * pageSize)}`, choices, {
						signal,
						blockedKind: "permission",
					}),
					signal,
				);
				if (signal.aborted || !answer || !choices.includes(answer)) break;
				if (answer === nextPage) page++;
				else if (answer === previousPage) page--;
				else {
					const selected = options[labels.indexOf(answer)];
					if (selected) return { outcome: { outcome: "selected", optionId: selected.optionId } };
					break;
				}
			}
		} catch {
			// Withdrawal or UI shutdown grants nothing.
		}
		return cancelled;
	}
}
