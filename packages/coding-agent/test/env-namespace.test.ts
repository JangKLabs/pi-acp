import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

const sourceResolver = new URL("../src/experimental/source-resolver.ts", import.meta.url).href;
const config = new URL("../src/config.ts", import.meta.url).href;
const setup = new URL("../src/cli/setup.ts", import.meta.url).href;

function probe(env: NodeJS.ProcessEnv) {
	const script = `import { getShareViewerUrl } from ${JSON.stringify(config)};
import { setupCli } from ${JSON.stringify(setup)};
setupCli();
console.log(JSON.stringify({
	shareUrl: getShareViewerUrl("test"),
	forkMarker: process.env.PI_ACP_CODING_AGENT,
	stockMarker: process.env.PI_CODING_AGENT,
}));`;
	const childEnv = { ...process.env, ...env };
	delete childEnv.PI_CODING_AGENT;
	delete childEnv.PI_ACP_CODING_AGENT;
	return JSON.parse(
		execFileSync(process.execPath, ["--import", sourceResolver, "--input-type=module", "-e", script], {
			encoding: "utf8",
			env: childEnv,
			timeout: 15_000,
		}),
	);
}

test("CLI setup publishes only the fork marker and ignores the stock share-viewer override", () => {
	// This legacy name is intentional: the fork must ignore it.
	const stock = { PI_SHARE_VIEWER_URL: "https://stock.example/" };
	expect(probe({ ...stock, PI_ACP_SHARE_VIEWER_URL: undefined })).toEqual({
		shareUrl: "https://pi.dev/session/#test",
		forkMarker: "true",
	});
	expect(probe({ ...stock, PI_ACP_SHARE_VIEWER_URL: "https://fork.example/" })).toEqual({
		shareUrl: "https://fork.example/#test",
		forkMarker: "true",
	});
});
