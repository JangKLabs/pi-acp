import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportFromFile } from "../src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "../src/core/session-manager.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const templateDir = new URL("../src/core/export-html/", import.meta.url);
const readTemplateFile = (path: string) => readFileSync(new URL(path, templateDir), "utf-8");

// #12608
describe("HTML export embedded scripts", () => {
	let tempDir: string;
	let html: string;

	beforeAll(async () => {
		initTheme("dark");
		tempDir = mkdtempSync(join(tmpdir(), "pi-export-scripts-"));
		const header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "embedded-scripts-test",
			timestamp: new Date(0).toISOString(),
			cwd: tempDir,
		} satisfies SessionHeader;
		const sessionPath = join(tempDir, "session.jsonl");
		const change = {
			type: "model_change",
			id: "a",
			parentId: null,
			timestamp: header.timestamp,
			provider: "acp",
			modelId: "worker",
		};
		const reply = {
			type: "message",
			id: "b",
			parentId: "a",
			timestamp: header.timestamp,
			message: { role: "assistant", provider: "acpx", model: "agy/hydrogen", content: [] },
		};
		writeFileSync(sessionPath, [header, change, reply].map((entry) => JSON.stringify(entry)).join("\n"));
		html = readFileSync(await exportFromFile(sessionPath, join(tempDir, "out.html")), "utf8");
	});

	afterAll(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("shows ACPx in model changes and statistics without rewriting either stored provider", () => {
		const sessionData = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
		const viewer = readTemplateFile("template.js").replace(
			"function renderHeader()",
			"return [renderEntry(entries[0]), globalStats.models, entries[0].provider, entries[1].message.provider]; function renderHeader()",
		);
		const result = runInNewContext(viewer, {
			atob,
			TextDecoder,
			URLSearchParams,
			document: { getElementById: () => ({ textContent: sessionData }), querySelector: () => null },
			window: { location: { search: "" } },
		});
		expect(result).toEqual([expect.stringContaining("ACPx/worker"), ["ACPx/agy/hydrogen"], "acp", "acpx"]);
	});

	it("keeps the dollar sign in the header cost", () => {
		expect(html).toContain("$${totalCost.toFixed(3)}");
	});

	it.each(["template.js", "vendor/marked.min.js", "vendor/marked-cjk-friendly.min.js", "vendor/highlight.min.js"])(
		"embeds %s unchanged",
		(path) => {
			expect(html).toContain(readTemplateFile(path));
		},
	);
});
