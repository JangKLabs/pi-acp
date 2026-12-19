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
const select = () =>
	vi
		.fn<ExtensionUIContext["select"]>()
		.mockImplementation(async (_, options) => options.find((o) => o.startsWith("allow_once:")));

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

	it("uses only canonical tool scope and the active registration", async () => {
		const f = await fixture({ loan: true });
		try {
			await f.select();
			await f.harness.session.prompt("correlate");
			const wire = f.readWire();
			expect(correlated(wire, "verified")).toBe("selected");
			for (const label of [
				"cleared",
				"unlent",
				"other-registration",
				"server-only",
				"prefix",
				"bare-read",
				"bare-native",
				"other-server",
				"unknown-id",
			])
				expect(correlated(wire, label), label).toBe("cancelled");
			// The approval only opens the door: the call itself still runs through Pi's tool policy.
			expect(wire).toContainEqual({ returned: expect.objectContaining({ isError: false }) });
			expect(readFileSync(join(f.dir, "correlate.txt"), "utf8")).toBe("from Pi");
			expect(getAssistantTexts(f.harness).filter(Boolean)).toEqual(["correlated"]);

			await f.harness.session.prompt("correlate-clear");
			const next = f.readWire();
			expect(correlated(next, "stale-id")).toEqual("cancelled");
			expect(correlated(next, "live")).toEqual("selected");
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
			// "write" is both a lent Pi tool and a plausible guest-native name; a spelling is not attribution.
			expect(correlated(f.readWire(), "bare-read")).toBe("cancelled");
			expect(
				f
					.readWire()
					.filter((entry) => entry.correlate && entry.outcome === "selected")
					.map((entry) => entry.correlate),
			).toEqual(["verified"]);
		} finally {
			await f.close();
		}
	});

	it("reviews destructive, unnamed and wrapper actions by default", async () => {
		const f = await fixture({ loan: false, native: true });
		const review = select();
		try {
			await f.select({ select: review });
			await f.harness.session.prompt("native-correlate");
			const wire = f.readWire();
			const reviewed = [
				"hydrated",
				"no-args",
				"mcp-name",
				"destructive",
				"unrecognized",
				"server",
				"call-wrapper",
				"not-reviewed",
			];
			for (const label of reviewed) expect(nativeCorrelated(wire, label), label).toBe("selected");
			expect(review).toHaveBeenCalledTimes(reviewed.length);
			expect(review.mock.calls[0][0]).toContain('{"Path":"a.txt"}');
			expect(review.mock.calls[3][0]).toContain("erase_all");
			expect(f.hook).not.toHaveBeenCalled();
		} finally {
			await f.close();
		}
	});

	it("rejects unmatched and cross-session approvals", async () => {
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
		expect(synthesized.wire).toContainEqual({ setup: true, loan: true });
		expect(synthesized.texts).toEqual(["Pi accepted", "Pi veto", "correlated"]);
	});

	it("lends on a remote ACP2 route only through the same opt-in", async () => {
		const f = await fixture({ loan: true, remote: true });
		try {
			await f.select();
			await f.harness.session.prompt("allow");
			expect(f.readWire()).toContainEqual({ setup: true, loan: true });
		} finally {
			await f.close();
		}
	});

	it("does not review native calls in print mode even with the opt-in", async () => {
		const f = await fixture({ loan: false, native: true });
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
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
			expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("review requires a TUI or RPC controller"));
			expect(f.readWire().filter((e) => e.nativeCorrelate && e.outcome !== "cancelled")).toEqual([]);
		} finally {
			diagnostic.mockRestore();
			await f.close();
		}
	});

	it("applies the same review in rpc mode with a UI", async () => {
		const f = await fixture({ loan: false, native: true });
		const review = vi
			.fn<ExtensionUIContext["select"]>()
			.mockImplementation(async (_, options) => options.find((o) => o.startsWith("reject_once:")));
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
			expect(review).toHaveBeenCalledTimes(8);
		} finally {
			await f.close();
		}
	});
});
