import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { createLoanFixture as fixture } from "./acp-loan-fixture.ts";
import { getAssistantTexts } from "./harness.ts";

type Wire = Record<string, unknown>[];
const outcome = (wire: Wire, key: string, label: string) =>
	wire.find((entry) => entry[key] === label)?.outcome as string | undefined;
const correlated = (wire: Wire, label: string) => outcome(wire, "correlate", label);
const nativeCorrelated = (wire: Wire, label: string) => outcome(wire, "nativeCorrelate", label);
const select = () => vi.fn<ExtensionUIContext["select"]>().mockResolvedValue("Allow once");

describe.skipIf(process.platform === "win32")("ACP2+ lent tools and native review across harness conventions", () => {
	it("declares a private, non-expiring cache scope on discovery and listing", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			expect(f.readWire()).toContainEqual({ cache: { discover: ["private", 0], list: ["private", 0] } });
		} finally {
			await f.close();
		}
	});

	it("approves a lent tool under every harness naming and metadata convention", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("correlate");
			const wire = f.readWire();
			const allowed = "selected";
			for (const label of ["id-only", "claude-meta", "codex-server", "codex-named", "slash", "colon-title"])
				expect(correlated(wire, label), label).toEqual(allowed);
			// Only a server-qualified name of an active, lent tool is ever approved.
			for (const label of [
				"codex-unlent",
				"codex-other-server",
				"codex-no-flag",
				"bare-read",
				"bare-native",
				"other-server",
				"unknown-id",
			])
				expect(correlated(wire, label), label).toEqual("cancelled");
			// The approval only opens the door: the call itself still runs through Pi's tool policy.
			expect(wire).toContainEqual({ returned: expect.objectContaining({ isError: false }) });
			expect(readFileSync(join(f.dir, "correlate.txt"), "utf8")).toBe("from Pi");
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["correlated"]);

			await f.harness.session.prompt("correlate-clear");
			const next = f.readWire();
			expect(correlated(next, "stale-id")).toEqual("cancelled");
			expect(correlated(next, "live-codex")).toEqual("selected");
			expect(existsSync(join(f.dir, "stale.txt"))).toBe(false);
		} finally {
			await f.close();
		}
	});

	it("never approves a bare tool name through the loan, even with a matching lent tool", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("correlate");
			// "write" is both a lent Pi tool and a plausible guest-native name; only its MCP spelling counts.
			expect(correlated(f.readWire(), "bare-read")).toBe("cancelled");
			expect(
				f
					.readWire()
					.filter((entry) => entry.correlate && entry.outcome === "selected")
					.map((entry) => entry.correlate),
			).toEqual(["id-only", "claude-meta", "codex-server", "codex-named", "slash", "colon-title"]);
		} finally {
			await f.close();
		}
	});

	it("reviews native calls with correlated names and arguments, and refuses MCP wrappers", async () => {
		const f = await fixture({ loan: false, native: true });
		const review = select();
		try {
			await f.select({ select: review });
			await f.harness.session.prompt("native-correlate");
			const wire = f.readWire();
			const reviewed = ["id-only", "no-args", "claude-native"];
			for (const label of reviewed) expect(nativeCorrelated(wire, label), label).toEqual("selected");
			expect(wire.filter((entry) => entry.nativeCorrelate && entry.outcome === "selected")).toHaveLength(
				reviewed.length,
			);
			for (const label of ["mcp-name", "claude-mcp", "codex-approval", "call-wrapper", "not-reviewed"])
				expect(nativeCorrelated(wire, label), label).toEqual("cancelled");
			expect(review).toHaveBeenCalledTimes(reviewed.length);
			const [first, second, third] = review.mock.calls.map(([title]) => title);
			expect(first).toContain("guest tool write_file");
			expect(first).toContain('{"Path":"a.txt"}');
			// A call without arguments shows an empty object rather than failing the review.
			expect(second).toContain("guest tool write_file\n{}");
			expect(third).toContain("guest tool write_file");
			expect(f.hook).not.toHaveBeenCalled();
		} finally {
			await f.close();
		}
	});

	it("keeps the Agy eager naming working alongside the other conventions", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			expect(f.readWire()).toContainEqual({ approval: { outcome: "selected", optionId: "allow" } });
			expect(f.readWire()).toContainEqual({ wrongSession: { outcome: "cancelled" } });
			expect(f.readWire()).toContainEqual({ lazy: { outcome: "cancelled" } });
		} finally {
			await f.close();
		}
	});

	it("behaves identically whether the peer is marked as synthesized v1 or upgraded to native v2", async () => {
		// NC-CAP-01: the only wire difference is the peer's _meta["roger.synthesis"] marker.
		const run = async (synth: boolean) => {
			const f = await fixture({ loan: true, synth });
			try {
				await f.select();
				await f.harness.session.prompt("allow");
				await f.harness.session.prompt("veto");
				await f.harness.session.prompt("correlate");
				return {
					wire: f.readWire(),
					texts: getAssistantTexts(f.harness).filter(Boolean),
					allow: readFileSync(join(f.dir, "allow.txt"), "utf8"),
					correlate: readFileSync(join(f.dir, "correlate.txt"), "utf8"),
				};
			} finally {
				await f.close();
			}
		};
		const synthesized = await run(true);
		const native = await run(false);
		expect(native).toEqual(synthesized);
		expect(synthesized.wire).toContainEqual({ setup: true, loan: true, eager: ["pi"] });
		expect(synthesized.texts).toEqual(["Pi accepted", "Pi veto", "correlated"]);
	});

	it("lends on a remote ACP2 route only through the same opt-in", async () => {
		const f = await fixture({ loan: true, remote: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			expect(f.readWire()).toContainEqual({ setup: true, loan: true, eager: ["pi"] });
		} finally {
			await f.close();
		}
	});

	it("does not review native calls in print mode even with the opt-in", async () => {
		const f = await fixture({ loan: false, native: true });
		const review = select();
		try {
			await f.select(false);
			await f.harness.session.prompt("native-correlate");
			await vi.waitFor(() =>
				expect(
					f
						.readWire()
						.filter((entry) => entry.nativeCorrelate)
						.map((entry) => entry.nativeCorrelate),
				).toHaveLength(8),
			);
			expect(review).not.toHaveBeenCalled();
		} finally {
			await f.close();
		}
	});

	it("applies the same review in rpc mode with a UI", async () => {
		const f = await fixture({ loan: false, native: true });
		const review = vi.fn<ExtensionUIContext["select"]>().mockResolvedValue("Reject once");
		try {
			await f.select({ select: review }, "rpc");
			await f.harness.session.prompt("native-correlate");
			await vi.waitFor(() =>
				expect(
					f
						.readWire()
						.filter((entry) => entry.nativeCorrelate)
						.map((entry) => entry.nativeCorrelate),
				).toHaveLength(8),
			);
			expect(review).toHaveBeenCalledTimes(3);
		} finally {
			await f.close();
		}
	});
});
