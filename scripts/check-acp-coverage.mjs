// Compare each component column against the SDK that the coding agent actually resolves.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../packages/coding-agent/package.json", import.meta.url));
const expected = new Map();
const upstream = process.argv.includes("--upstream");
await Promise.all(["v1", "v2"].map(async (version) => {
	const files = ["schema.json", "schema.unstable.json"];
	const sdk = files.map((file) => collect(version, require(`@agentclientprotocol/sdk/schema/${version}/${file}`)));
	for (const set of sdk) for (const key of set) expected.set(key, "SDK only");

	// Root checks run offline. These are the differences between SDK 2.15.0 and the
	// published schemas at 0514d64f. --upstream recomputes both sets without the overrides.
	let [base, draft] = sdk;
	if (upstream) {
		[base, draft] = await Promise.all(files.map(async (file) => {
			const url = `https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/main/schema/${version}/${file}`;
			const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
			if (!response.ok) throw new Error(`${url}: ${response.status}`);
			return collect(version, await response.json());
		}));
	} else {
		base.add(`${version} C>A req session/options`);
		draft.add(`${version} A>C upd token_usage`);
		draft.delete("v1 C>A req session/rewind");
		draft.delete("v1 A>C upd session_rewound");
	}
	for (const key of draft) expected.set(key, version === "v1" ? "Draft" : "Preview draft");
	for (const key of base) expected.set(key, version === "v1" ? "Stable" : "Preview");
}));

const doc = readFileSync(new URL("../docs/acp-coverage.md", import.meta.url), "utf8");
const stamps = new Set([...doc.matchAll(/^\| \[([RPA]\d+)\] \| `[a-f0-9]{7,40}` \| \d{4}-\d\d-\d\d \|/gm)].map((m) => m[1]));
const missing = new Set(expected.keys());
for (const line of doc.split("\n")) {
	if (!line.startsWith("| `v")) continue;
	const [label, stability, ...cells] = line.slice(1, -1).split("|").map((s) => s.trim());
	const key = label.slice(1, -1);
	if (!missing.delete(key)) fail(`Unexpected or duplicate message: ${label}`);
	if (expected.get(key) !== stability) fail(`${label}: expected stability ${expected.get(key)}`);
	if (cells.length !== 2) fail(`Expected two component cells: ${label}`);
	for (const [i, name] of ["Roger", "Pi-ACP"].entries()) {
		const cell = cells[i] ?? "";
		const stamp = /\[([RPA]\d+)\]$/.exec(cell)?.[1];
		const prefix = name === "Roger" ? /^[RA]/ : /^P/;
		if (!/^\*\*[^*]+\*\* .+ `[^`]+:[1-9]\d*[^`]*` /.test(cell) || !prefix.test(stamp ?? "") || !stamps.has(stamp)) {
			fail(`${label} / ${name}: expected status, behavior, file:line and verification stamp`);
		}
	}
}
for (const key of missing) fail(`Missing message: ${key}`);
if (!process.exitCode) {
	if (process.argv.includes("--keys")) console.log([...expected.keys()].sort().join("\n"));
	else console.log(`${expected.size} ACP rows × 2 components`);
}

function fail(message) {
	console.error(`docs/acp-coverage.md: ${message}`);
	process.exitCode = 1;
}

// The envelope names identify the sender. A method name alone loses both the direction
// and the request/notification distinction (notably mcp/message and proxy/successor).
function collect(version, schema) {
	const defs = schema.$defs;
	const keys = new Set();
	const classified = new Set();
	function envelope(params, kind, directions) {
		for (const node of nodes(params)) {
			if (!node.$ref) continue;
			const type = node.$ref.split("/").at(-1);
			const method = type === "ExtRequest" || type === "ExtNotification" ? "_*" : defs[type]["x-method"];
			if (!method) throw new Error(`No ACP method for ${type}`);
			classified.add(type);
			for (const dir of directions) {
				if (dir === "P>D" && method === "proxy/initialize") continue;
				keys.add(`${version} ${dir} ${kind} ${method}`);
			}
		}
	}
	for (const [role, directions] of [["Client", ["C>A"]], ["Agent", ["A>C"]], ["Proxy", ["D>P", "P>D"]]]) {
		if (role === "Proxy" && !defs.ProxyRequest) continue;
		envelope(defs[role + "Request"].properties.params, "req", directions);
		envelope(defs[role + "Notification"].properties.params, "ntf", directions);
	}
	const protocol = schema.anyOf.find((s) => s.title === "ProtocolLevel");
	envelope(protocol.properties.params, "ntf", ["C>A", "A>C"]);
	for (const [type, def] of Object.entries(defs)) {
		if (def["x-method"] && !type.endsWith("Response") && !classified.has(type)) {
			throw new Error(`Unclassified ACP message: ${version} ${type}`);
		}
	}
	for (const node of nodes(defs.SessionUpdate)) {
		const variant = node.properties?.sessionUpdate?.const;
		if (variant) keys.add(`${version} A>C upd ${variant}`);
	}
	return keys;
}

function* nodes(value) {
	if (typeof value !== "object" || value === null) return;
	yield value;
	for (const child of Object.values(value)) yield* nodes(child);
}
