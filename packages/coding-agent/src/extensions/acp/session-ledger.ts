/** Out-of-band index from Pi's local session to the remote ACP session. Not a transcript checkpoint. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";

export type LedgerStatus = "open" | "settled" | "cancelled" | "closed";

export interface LedgerIdentity {
	localSessionId: string;
	sessionFile: string | null;
	provider: string;
	modelId: string;
	route: string;
	endpoint: string;
	remoteSessionId: string;
	cwd: string;
}

const previous = z.object({
	version: z.literal(1),
	remoteSessionId: z.string(),
	createdAt: z.string(),
});

export function sessionLedgerRoot(): string {
	return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi-acp", "sessions");
}

/** A safe session ID names its own file; anything else is indexed by digest, so no ID can escape the directory. */
export function sessionLedgerFile(root: string, localSessionId: string): string {
	const safe = /^[A-Za-z0-9._-]+$/.test(localSessionId) && localSessionId !== "." && localSessionId !== "..";
	const key = safe ? localSessionId : createHash("sha256").update(localSessionId).digest("hex");
	return join(root, `${key}.json`);
}

/** One JSON record per Pi session, replaced atomically. The same remote session keeps its creation time. */
export class AcpSessionLedger {
	private readonly root: string;

	constructor(root: string = sessionLedgerRoot()) {
		this.root = root;
	}

	record(identity: LedgerIdentity, status: LedgerStatus): void {
		mkdirSync(this.root, { recursive: true });
		const file = sessionLedgerFile(this.root, identity.localSessionId);
		const now = new Date().toISOString();
		const createdAt = this.createdAtOf(file, identity.remoteSessionId) ?? now;
		const entry = {
			version: 1,
			...identity,
			sessionFile: identity.sessionFile ?? null,
			status,
			createdAt,
			updatedAt: now,
		};
		const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
		renameSync(temporary, file);
	}

	private createdAtOf(file: string, remoteSessionId: string): string | undefined {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return;
		}
		const saved = previous.safeParse(parsed);
		return saved.success && saved.data.remoteSessionId === remoteSessionId ? saved.data.createdAt : undefined;
	}
}
