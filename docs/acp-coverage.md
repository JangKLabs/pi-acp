# ACP message coverage

Find the wire name, then read across the row. A relay can deliver a request that neither client implements. For example, Roger relays `elicitation/create`; Pi can show a form, while Cellar drops the responder. These are source revisions, not deployment claims.

- [v1 messages](#v1-messages) · [v1 session updates](#v1-session-updates)
- [v2 messages](#v2-messages) · [v2 session updates](#v2-session-updates) · [v2 retries](#v2-retries)
- [Updating this table](#updating-this-table)

**Keys.** `C>A` is client to agent; `A>C` is the reverse. `D` is the conductor and `P` a proxy. `req` includes the correlated result or error; `ntf` has no reply. `upd` is the value of `sessionUpdate` inside `session/update`, not a separate RPC. `_*` denotes the open extension slot, not a finite list of vendor names. Inner MCP operations such as `tools/call` travel inside `mcp/message`.

**Stability.** Stable means the [v1 schema](https://agentclientprotocol.com/protocol/v1/schema.md); Preview means the [v2 schema](https://agentclientprotocol.com/protocol/v2/schema.md). Draft and Preview draft occur only in the corresponding [unstable schemas](https://github.com/agentclientprotocol/agent-client-protocol/tree/0514d64fa228df0b9def0446829d49046fc2e0f4/schema). SDK only means the pinned SDK still includes a name absent from those upstream catalogs. Stability describes the protocol, not implementation quality.

## Evidence

Each cell ends with a verification stamp. File paths start in the directory in that stamp's row. For an unused method the line points to the relevant dispatch or session driver, not a call site. A source trace establishes implementation behavior, not live vendor support.

| Stamp | Commit | Verified (UTC) | Component and evidence |
| --- | --- | --- | --- |
| [R1] | `3096297` | 2026-12-17 | Roger/Wilco · `crates/roger-acp/src/` · relay trace and controlled peers |
| [P1] | `77425ca9c` | 2026-12-17 | Pi-ACP · `packages/coding-agent/src/extensions/acp/` · source trace and selected offline ACP suites |
| [P2] | `b09dbedf1` | 2026-12-17 | Pi-ACP · `packages/coding-agent/src/extensions/acp/` · source trace, controlled cancellation and resume, connection lifetime and usage tests |
| [P3] | `fec7ff18c` | 2026-12-17 | Pi-ACP · base of this local ACP2 Pi tool loan change, exercised with a stdio peer and real Pi tools |
| [C1] | `7f31bcf` | 2026-12-17 | Cellar · `crates/cellar-daemon/src/runtime/` · daemon and Rust SDK 5.9.0 source trace |

[R1]: https://github.com/JangMan-J/roger-wilco/tree/309629706fa238aac88d0d2cdb7c2f9d490520b8/crates/roger-acp/src
[P1]: https://github.com/JangKLabs/pi-acp/tree/77425ca9c13fc99dc139b4679851d8e2516366c5/packages/coding-agent/src/extensions/acp
[P2]: https://github.com/JangKLabs/pi-acp/tree/b09dbedf14d1d4a0f402832bdab171649036ae90/packages/coding-agent/src/extensions/acp
[P3]: ../packages/coding-agent/src/extensions/acp/pi-tools.ts

For a direct local Roger ACP2 target, set `"piTools": {"acp2/<target>": ["read", "edit"]}` in Pi's `roger.json` and select `ACP2/<target>/<model>`. Only explicitly named active tools are eligible. The dedicated `pi` MCP server lends them during the active Pi turn and Pi's normal tool policy still runs. If the guest reports `idle(cancelled)` with a lent call still pending, Pi aborts the local turn and cancels the MCP request without sending `session/cancel` back. A completed result followed by normal idle ends the turn without aborting it. The existing `mcpOverAcp` list is independent. This opt-in does not remove the guest's native tools or confine the guest.

Separately, `"piNativePermissions": {"acp2/local": ["write_file", "run_command"]}` in Pi's agent-dir `roger.json` lets Pi review those exact native tool names in the active, inserted turn of that direct local ACP2 route. TUI and RPC use Pi's permission selector with Reject once first and the guest's full structured arguments (paged for long inputs). Approval only selects the guest's `allow_once` option; Pi does not execute the tool or run its local tool hooks. The guest's own rules need to ask Pi in the first place. Missing UI, cancellation, the wrong session, and MCP wrapper names cannot gain native approval. This setting neither requires nor enables a Pi tool loan.

For direct local ACP2 Agy targets, Pi's agent-dir `roger.json` can also set:

```json
{
  "sessionOptions": {
    "acp2/local": {
      "config": { "mode": "default", "thought_level": "high" },
      "systemPromptAppend": "Use concise progress updates."
    }
  }
}
```

Each option is optional. Model selection stays with the Pi picker or `--model`. After selecting the model, Pi applies the requested mode and then thought level before dispatching input. It skips values already reported by the peer and refuses to send the prompt if a requested value is not offered or the setter does not confirm it. With no explicit value Pi leaves that selector alone. `systemPromptAppend` is sent as `_meta.antigravity.systemPrompt.append` on new and resume, alongside any eager Pi MCP declaration; ACP does not confirm that the guest applied this metadata. Changing either selector setting or the append text changes the Pi endpoint key so an older checkpoint is not reused.

To use Pi's normal thinking control instead of a fixed `config.thought_level`, set `"thinkingLevels": ["low", "medium", "high", "xhigh"]` in the same `sessionOptions` route entry. The two settings are mutually exclusive. Only the listed Pi levels are exposed; before each new user prompt Pi checks the selected level against the guest's negotiated `thought_level` choices and applies that exact value. An unsupported choice stops the prompt rather than choosing a fallback. Changing the selected level keeps the same session; changing the configured list changes its endpoint key. A parked tool continuation keeps the original turn's level and sends neither a config change nor a second prompt.

Set `"images": true` in the same direct local ACP2 route entry to pass Pi's normalized user attachments. Pi sends only the new user prompt's text and image blocks, in order, including image-only prompts. If the peer did not advertise `capabilities.session.prompt.image`, Pi reports an error before sending the prompt. Text-only prompts still work; without this opt-in, prompt handling is unchanged. This does not enable image tool results or replay attachments on a tool continuation.

[C1]: https://github.com/JangMan-J/cellar/tree/7f31bcf3133bcd17249ee6ae611d8f6ea68b9bff/crates/cellar-daemon/src/runtime

**Roger routes.** Relay covers both local `roger acp open` (`cli.rs:514`) and Wilco `serve` / `connect` (`lib.rs:437,462,473`; QUIC stream in `crates/wilco/src/peer/acp.rs:48`). The controlled Wilco check used a private `connect --local` stream, not a second host. The same endpoint forwards both directions (`lib.rs:297–337`). Relay means the payload reaches the peer, not that IDs stay byte-identical. A qualifying ACP1 Antigravity 1.5.32 handshake selects the SDK HTTP bridge even without named providers. The bridge can rewrite IDs and MCP declarations (`http_mcp.rs:53–101`). This is not native ACP MCP support in that agent. “Adapts” identifies changes to ordinary forwarding.

**Client boundaries.** Pi exposes forms only with a TUI and UI context (`index.ts:88` [P2]). Unhandled requests get method-not-found; the SDK routes request cancellation by ID (`@agentclientprotocol/sdk/dist/core/jsonrpc.js:567,763,843`). In Cellar, “Dropped” means a Rust responder goes out of scope: internal error -32603, or -32800 if already cancelled (`agent-client-protocol/src/concepts/error_handling.rs:49`). “Activity” means an update counts as activity without contributing answer text. Neither client's permission cancellation answers an elicitation.

**Legacy v1.** Outside the current schema, both clients can send `session/set_model` when the agent offers no model selector (Pi `v1.ts:89` [P2], Cellar `acp.rs:281` [C1]). Roger uses the generic request relay (`lib.rs:297` [R1]).

**Pi session lifetime.** Changing models on the same ACP endpoint reuses the connection. Selecting a non-ACP model leaves it open. Switching to another ACP endpoint or navigating to a different transcript branch closes it (`index.ts:80,107,125` [P2]). The endpoint includes the transport, working directory and MCP grants (`resume.ts:19,34` [P2]). Pi rejects overlapping prompts while a cancelled turn settles. A slow cancellation saves the live session’s resumable ID for the next process. An explicit cancellation error does not (`connection.ts:137,151`, `index.ts:98` [P2]). Failed setup or a dead transport allows a fresh connection on the next attempt (`connection.ts:95,103`, `index.ts:80` [P2]).

## V1 messages

### Client to agent

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v1 C>A req initialize` | Stable | **Adapts** Pins catalog version; deduplicates capability keys. Eligible HTTP bridge adds MCP. `lib.rs:127,177,344; http_mcp.rs:53` [R1] | **Sends** Checks version 1, offers forms only in the TUI, reads session and MCP flags. `v1.ts:48` [P1] | **Sends** Checks version and inspects MCP and prompt capabilities; no forms. `acp.rs:320` [C1] |
| `v1 C>A req authenticate` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Leaves authentication to the launched agent. `v1.ts:41` [P1] | **Unused** Leaves authentication to the launched agent. `acp.rs:318` [C1] |
| `v1 C>A req providers/list` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No provider management over ACP. `v1.ts:41` [P1] | **Unused** No provider management over ACP. `acp.rs:318` [C1] |
| `v1 C>A req providers/set` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No provider management over ACP. `v1.ts:41` [P1] | **Unused** No provider management over ACP. `acp.rs:318` [C1] |
| `v1 C>A req providers/disable` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No provider management over ACP. `v1.ts:41` [P1] | **Unused** No provider management over ACP. `acp.rs:318` [C1] |
| `v1 C>A req logout` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Leaves authentication to the launched agent. `v1.ts:41` [P1] | **Unused** Leaves authentication to the launched agent. `acp.rs:318` [C1] |
| `v1 C>A req auth/status` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Leaves authentication to the launched agent. `v1.ts:41` [P1] | **Unused** Leaves authentication to the launched agent. `acp.rs:318` [C1] |
| `v1 C>A req quota/status` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Does not poll quota. `v1.ts:41` [P1] | **Unused** Does not poll quota. `acp.rs:318` [C1] |
| `v1 C>A req session/new` | Stable | **Relay** Relays setup and reply. `lib.rs:297` [R1] | **Sends** Sends cwd and negotiated MCP declarations for a fresh session. `v1.ts:73` [P1] | **Sends** Supplies seat cwd and negotiated tools. `acp.rs:352` [C1] |
| `v1 C>A req session/load` | Stable | **Adapts** Rewrites known missing-session errors for the requested ID to -32002. `lib.rs:151,216,273` [R1] | **Unused** Uses resume rather than load. `v1.ts:41` [P1] | **Unused** Uses resume rather than load. `acp.rs:318` [C1] |
| `v1 C>A req session/list` | Stable | **Adapts** Rewrites matching invalid cursor errors from -32603 to -32602. `lib.rs:145,209` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/delete` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/fork` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/rewind` | SDK only | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/archive` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/unarchive` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/status` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/options` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/set_title` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v1.ts:41` [P1] | **Unused** No remote session management call. `acp.rs:318` [C1] |
| `v1 C>A req session/resume` | Stable | **Adapts** Rewrites known missing-session errors for the requested ID to -32002. `lib.rs:151,216,273` [R1] | **Sends** If advertised, resumes the same endpoint after disconnect or restart, including after a cancelled turn. Falls back to new only for a matching missing ID. `v1.ts:73, resume.ts:58,86` [P2] | **Sends** Restores a matching checkpoint; missing session requests a fresh turn. `acp.rs:342` [C1] |
| `v1 C>A req session/close` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Sends** If advertised, closes on session disposal or endpoint change after releasing tools (1.5 s timeout). Cancellation and prompt errors keep a healthy session open. `v1.ts:63, index.ts:85,106` [P2] | **Sends** Closes after the turn if advertised; 1.5 s grace. `acp.rs:382` [C1] |
| `v1 C>A req session/set_mode` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Selects models, not session modes. `v1.ts:41` [P1] | **Unused** Selects models, not session modes. `acp.rs:318` [C1] |
| `v1 C>A req session/set_config_option` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Sends** Switches models on the same endpoint and verifies the selected ID. Falls back to session/set_model if there is no selector. `v1.ts:89,92` [P2] | **Sends** Changes the selected model if needed and verifies it. `acp.rs:263` [C1] |
| `v1 C>A req session/prompt` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Sends** Sends text once and takes the stop reason from the reply. Rejects another prompt while the previous turn is settling. `v1.ts:116, connection.ts:137` [P2] | **Sends** Sends seat context and prompt blocks; can continue after budget stops. `acp.rs:402` [C1] |
| `v1 C>A req _*` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No custom extension message sent. `v1.ts:41` [P1] | **Unused** No custom extension message sent. `acp.rs:318` [C1] |
| `v1 C>A ntf session/cancel` | Stable | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Sends** Esc cancels the turn and aborts its session-scoped forms. After 1.5 s Pi stops waiting locally and saves the resumable ID even if the reply is late. `v1.ts:103, connection.ts:151` [P2] | **Sends** Sends on abort and drains through the prompt response. `acp.rs:407` [C1] |
| `v1 C>A ntf mcp/message` | Draft | **Adapts** Plain routes relay. The HTTP bridge consumes this notification. `lib.rs:297; http_mcp.rs:76` [R1] | **Sends** Relays progress under the calling agent’s token. `mcp-over-acp.ts:53` [P1] | **Sends** Reports queued work under the request’s progress token. `acp/mcp.rs:128` [C1] |
| `v1 C>A ntf _*` | Stable | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Unused** No custom extension message sent. `v1.ts:41` [P1] | **Unused** No custom extension message sent. `acp.rs:318` [C1] |
| `v1 C>A ntf $/cancel_request` | Stable | **Relay** Maps pending IDs across the bridge; drops unknown bridge IDs. `lib.rs:297; http_mcp.rs:77` [R1] | **SDK** Cancels individual setup, model selection or close RPCs on timeout. Esc during a prompt sends session/cancel. `connection.ts:95,121, v1.ts:67` [P2] | **SDK** No explicit send here; seat abort uses session/cancel. `acp.rs:407` [C1] |

### Agent to client

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v1 A>C req fs/write_text_file` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req fs/read_text_file` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req session/request_permission` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Handles** Returns cancelled; does not grant permission. `v1.ts:29` [P1] | **Handles** Returns Cancelled independently of seat tools. `acp.rs:429` [C1] |
| `v1 A>C req terminal/create` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req terminal/output` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req terminal/release` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req terminal/wait_for_exit` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req terminal/kill` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C req elicitation/create` | Stable | **Relay** Preserves scope, actions and per-request cancellation. `lib.rs:297; http_mcp.rs:77` [R1] | **Handles** TUI accepts, declines or cancels forms. Esc aborts session-scoped forms on the active turn. No UI or URL mode returns -32602. `v1.ts:32,105, elicitation.ts:79` [P2] | **Dropped** No form UI; dropped responder yields -32603, not an answer. `acp.rs:435` [C1] |
| `v1 A>C req mcp/message` | Draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Handles** Routes registered tools and forwards form continuations to the upstream. `mcp-over-acp.ts:107` [P1] | **Handles** Checks seat scope, queues calls and rejects continuations (-32602). `acp/mcp.rs:146` [C1] |
| `v1 A>C req _*` | Stable | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v1.ts:27` [P1] | **Dropped** No responder; SDK returns -32603. `acp.rs:435` [C1] |
| `v1 A>C ntf session/update` | Stable | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Handles** Filters by session while the prompt is pending. `v1.ts:34` [P1] | **Handles** Projects answer text and counts other updates as activity. `acp.rs:415` [C1] |
| `v1 A>C ntf elicitation/complete` | Stable | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v1.ts:34` [P1] | **Ignored** No seat handler. `acp.rs:435` [C1] |
| `v1 A>C ntf auth/status_update` | Stable | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v1.ts:34` [P1] | **Ignored** No seat handler. `acp.rs:435` [C1] |
| `v1 A>C ntf quota/status_update` | Draft | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v1.ts:34` [P1] | **Ignored** No seat handler. `acp.rs:435` [C1] |
| `v1 A>C ntf _*` | Stable | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v1.ts:34` [P1] | **Ignored** No seat handler. `acp.rs:435` [C1] |
| `v1 A>C ntf $/cancel_request` | Stable | **Relay** Maps pending IDs across the bridge; drops unknown bridge IDs. `lib.rs:297; http_mcp.rs:77` [R1] | **SDK** Aborts the matching form or provider request by ID. `elicitation.ts:75, mcp-over-acp.ts:127` [P1] | **SDK** Routes cancellation to the matching operation token. `acp/mcp.rs:206` [C1] |

### Conductor and proxy

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v1 D>P req proxy/initialize` | Draft | **Internal** SDK bridge only; not on external links. `http_mcp.rs:76-77` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **SDK** Uses an SDK proxy to reattach seat tools on resume. `acp.rs:310` [C1] |
| `v1 D>P req proxy/successor` | Draft | **Internal** SDK bridge only; not on external links. `http_mcp.rs:76-77` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **SDK** SDK conductor delivers successor traffic to the resume proxy. `acp.rs:310` [C1] |
| `v1 P>D req proxy/successor` | Draft | **Internal** SDK bridge only; not on external links. `http_mcp.rs:76-77` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **SDK** SDK proxy forwards toward the successor on tool resume. `acp.rs:310` [C1] |
| `v1 D>P ntf proxy/successor` | Draft | **Internal** SDK bridge only; not on external links. `http_mcp.rs:76-77` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **SDK** SDK conductor delivers successor traffic to the resume proxy. `acp.rs:310` [C1] |
| `v1 P>D ntf proxy/successor` | Draft | **Internal** SDK bridge only; not on external links. `http_mcp.rs:76-77` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **SDK** SDK proxy forwards toward the successor on tool resume. `acp.rs:310` [C1] |

## V1 session updates

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v1 A>C upd agent_message_chunk` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Appends text, grouping adjacent chunks by kind and ID. `v1.ts:136` [P1] | **Handles** Emits text deltas; non-text counts as activity. `acp.rs:417` [C1] |
| `v1 A>C upd agent_thought_chunk` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Appends text as thinking until the kind or ID changes. `v1.ts:137` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd available_commands_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd compaction_summary_chunk` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd compaction_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd config_option_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** Model selection uses setup and setter replies, not updates. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd current_mode_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd cursor_update` | Draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd notice` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd plan` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd plan_removed` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd plan_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd prompt_suggestions_update` | Draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd session_info_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd session_message` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd session_message_chunk` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd session_rewound` | SDK only | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd subagent_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd tool_call` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Shows remote tool status; does not execute a Pi tool. `v1.ts:131` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd tool_call_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Shows remote tool status, not arguments or results. `v1.ts:132` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd token_usage` | Draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Unsupported** Does not negotiate or display this draft payload. Live context and cost come from usage_update. `v1.ts:49,142` [P2] | **Unsupported** No token usage negotiation or seat display. `acp.rs:320` [C1] |
| `v1 A>C upd usage_update` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Displays** Shows reported context tokens, window and session cost during the turn, not as answer text or per-response usage. `v1.ts:143, usage.ts:12, index.ts:192` [P2] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |
| `v1 A>C upd user_message_chunk` | Stable | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** Does not consume the user echo. `v1.ts:130` [P1] | **Activity** Signals seat activity; no content. `acp.rs:421` [C1] |

## V2 messages

### Client to agent

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v2 C>A req initialize` | Preview | **Adapts** Pins catalog version and deduplicates capability keys. `lib.rs:127,177,344` [R1] | **Sends** Checks version 2 and session capability, including support for opted-in image prompts. Only TUI offers forms. `v2.ts:64–72` [P3] | **Sends** Checks version and inspects MCP and prompt capabilities; no forms. `acp/v2.rs:46` [C1] |
| `v2 C>A req auth/login` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Leaves authentication to the launched agent. `v2.ts:40` [P1] | **Unused** Leaves authentication to the launched agent. `acp/v2.rs:44` [C1] |
| `v2 C>A req providers/list` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No provider management over ACP. `v2.ts:40` [P1] | **Unused** No provider management over ACP. `acp/v2.rs:44` [C1] |
| `v2 C>A req providers/set` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No provider management over ACP. `v2.ts:40` [P1] | **Unused** No provider management over ACP. `acp/v2.rs:44` [C1] |
| `v2 C>A req providers/disable` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No provider management over ACP. `v2.ts:40` [P1] | **Unused** No provider management over ACP. `acp/v2.rs:44` [C1] |
| `v2 C>A req auth/logout` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Leaves authentication to the launched agent. `v2.ts:40` [P1] | **Unused** Leaves authentication to the launched agent. `acp/v2.rs:44` [C1] |
| `v2 C>A req auth/status` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Leaves authentication to the launched agent. `v2.ts:40` [P1] | **Unused** Leaves authentication to the launched agent. `acp/v2.rs:44` [C1] |
| `v2 C>A req quota/status` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Does not poll quota. `v2.ts:40` [P1] | **Unused** Does not poll quota. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/new` | Preview | **Relay** Relays setup and reply. `lib.rs:297` [R1] | **Sends** Sends cwd and negotiated declarations. A local loan declares `pi` with Agy eager discovery. Local opt-in append text shares the same Agy metadata. `v2.ts:81–110`, `mcp.ts:85–96` [P3] | **Sends** Supplies seat cwd and negotiated tools. `acp/v2.rs:89` [C1] |
| `v2 C>A req session/list` | Preview | **Adapts** Rewrites matching invalid cursor errors from -32603 to -32602. `lib.rs:145,209` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/delete` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/fork` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/rewind` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/archive` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/unarchive` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/status` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/options` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/set_title` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No remote session management call. `v2.ts:40` [P1] | **Unused** No remote session management call. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/resume` | Preview | **Relay** Relays setup and reply. `lib.rs:297` [R1] | **Sends** Resumes without replay; only a matching missing ID permits fallback. Sets up a fresh loan registration and sends append metadata again if opted in. `v2.ts:81–110`, `resume.ts:94–110` [P3] | **Sends** Restores a matching checkpoint; missing session requests a fresh turn. `acp/v2.rs:73` [C1] |
| `v2 C>A req session/close` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Sends** Stops the reader and releases registrations on disposal or endpoint change. A loan also closes on model switch or when Pi terminates with a parked call. `v2.ts:77–87`, `index.ts:111–136` [P3] | **Sends** Closes after foreground work; drains late answer corrections. `acp/v2.rs:173` [C1] |
| `v2 C>A req tool_call/cancel` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Cancels foreground work, not individual operations. `v2.ts:40` [P1] | **Unused** Cancels foreground work, not individual operations. `acp/v2.rs:44` [C1] |
| `v2 C>A req terminal/cancel` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** Cancels foreground work, not individual operations. `v2.ts:40` [P1] | **Unused** Cancels foreground work, not individual operations. `acp/v2.rs:44` [C1] |
| `v2 C>A req session/set_config_option` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Sends** Selects the model and verifies the returned ID. On opted-in direct local routes, applies and verifies `mode` and `thought_level` before input. `session-options.ts:25,39`, `connection.ts:158` [P3] | **Sends** Changes the selected model if needed and verifies it. `acp/v2.rs:236` [C1] |
| `v2 C>A req session/prompt` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Sends** Waits for matching echo, activity and idle. Retries one -32603 with the same key, not an ambiguous disconnect. Sends normalized user image blocks only on local opt-in and with negotiated image capability. Pi tool continuations return MCP results without another prompt. `v2.ts:263`, `index.ts:70`, `connection.ts:165` [P3] | **Sends** Submits blocks, matches insertion and waits for idle; can continue after budget stops. `acp/v2.rs:135` [C1] |
| `v2 C>A req _*` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Unused** No custom extension message sent. `v2.ts:40` [P1] | **Unused** No custom extension message sent. `acp/v2.rs:44` [C1] |
| `v2 C>A ntf session/cancel` | Preview | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Sends** Esc cancels foreground work, including a parked Pi loan. After 1.5 s Pi stops waiting locally and records the session ID if still connected. `connection.ts:151–162`, `pi-tools.ts:52–68` [P3] | **Sends** Cancels active work before closing the session. `acp/v2.rs:168` [C1] |
| `v2 C>A ntf mcp/message` | Preview draft | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Sends** Relays progress under the calling agent’s token. `mcp-over-acp.ts:53` [P1] | **Sends** Reports queued work under the request’s progress token. `acp/mcp.rs:128` [C1] |
| `v2 C>A ntf _*` | Preview | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Unused** No custom extension message sent. `v2.ts:40` [P1] | **Unused** No custom extension message sent. `acp/v2.rs:44` [C1] |
| `v2 C>A ntf $/cancel_request` | Preview | **Relay** Forwards the cancellation and the correlated reply. `lib.rs:297` [R1] | **SDK** Cancels individual setup, model selection or close RPCs on timeout. Esc during a prompt sends session/cancel. `connection.ts:95,121, v2.ts:75` [P2] | **SDK** No explicit send here; seat abort uses session/cancel. `acp/v2.rs:168` [C1] |

### Agent to client

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v2 A>C req session/request_permission` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Handles** Cancels unrelated requests. Allows an exact eagerly exposed tool in the active local loan to reach Pi's tool policy. Separately, TUI/RPC can allow or reject once for an opt-in guest-native tool with its arguments; Pi does not execute it. `v2.ts:36,178`, `pi-tools.ts:89`, `native-permissions.ts:28` [P3] | **Handles** Returns Cancelled independently of seat tools. `acp/v2.rs:35` [C1] |
| `v2 A>C req elicitation/create` | Preview | **Relay** Preserves scope, actions and per-request cancellation. `lib.rs:297` [R1] | **Handles** TUI handles forms; URL returns -32602. Without UI no handler (-32601). `v2.ts:34` [P1] | **Dropped** No form UI; dropped responder yields -32603, not an answer. `acp/v2.rs:34` [C1] |
| `v2 A>C req mcp/message` | Preview draft | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Handles** Routes configured providers and form continuations. For a local loan, parks one request at a time and returns the actual Pi tool result. `mcp-over-acp.ts:107`, `pi-tools.ts:93–153` [P3] | **Handles** Checks seat scope, queues calls and rejects continuations (-32602). `acp/mcp.rs:146` [C1] |
| `v2 A>C req _*` | Preview | **Relay** Forwards request and reply. `lib.rs:297` [R1] | **Rejected** No handler; SDK returns -32601. `v2.ts:28` [P1] | **Dropped** No responder; SDK returns -32603. `acp/v2.rs:34` [C1] |
| `v2 A>C ntf session/update` | Preview | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Handles** Filters by session after setup. Applies usage immediately; buffers other turn updates until the insertion receipt. `v2.ts:33,168` [P2] | **Handles** Queues updates for insertion, idle and answer processing. `acp/v2.rs:26` [C1] |
| `v2 A>C ntf elicitation/complete` | Preview | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v2.ts:30` [P1] | **Ignored** No seat handler. `acp/v2.rs:26` [C1] |
| `v2 A>C ntf auth/status_update` | Preview | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v2.ts:30` [P1] | **Ignored** No seat handler. `acp/v2.rs:26` [C1] |
| `v2 A>C ntf quota/status_update` | Preview draft | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v2.ts:30` [P1] | **Ignored** No seat handler. `acp/v2.rs:26` [C1] |
| `v2 A>C ntf _*` | Preview | **Relay** Forwards the notification. `lib.rs:297` [R1] | **Ignored** No notification handler. `v2.ts:30` [P1] | **Ignored** No seat handler. `acp/v2.rs:26` [C1] |
| `v2 A>C ntf $/cancel_request` | Preview | **Relay** Forwards the cancellation and the correlated reply. `lib.rs:297` [R1] | **SDK** Aborts the matching form or provider request by ID. Cancelling a borrowed MCP call also aborts its active Pi turn. `pi-tools.ts:133–146` [P3] | **SDK** Routes cancellation to the matching operation token. `acp/mcp.rs:206` [C1] |

### Conductor and proxy

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v2 D>P req proxy/initialize` | Preview draft | **Internal** No proxy role on either route. `http_mcp.rs:57` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **Unused** Resume builder binds seat tools without a proxy. `acp/v2.rs:73` [C1] |
| `v2 D>P req proxy/successor` | Preview draft | **Internal** No proxy role on either route. `http_mcp.rs:57` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **Unused** Resume builder binds seat tools without a proxy. `acp/v2.rs:73` [C1] |
| `v2 P>D req proxy/successor` | Preview draft | **Internal** No proxy role on either route. `http_mcp.rs:57` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **Unused** Resume builder binds seat tools without a proxy. `acp/v2.rs:73` [C1] |
| `v2 D>P ntf proxy/successor` | Preview draft | **Internal** No proxy role on either route. `http_mcp.rs:57` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **Unused** Resume builder binds seat tools without a proxy. `acp/v2.rs:73` [C1] |
| `v2 P>D ntf proxy/successor` | Preview draft | **Internal** No proxy role on either route. `http_mcp.rs:57` [R1] | **Unused** Connects directly as an ACP client, not a proxy. `connection.ts:71` [P1] | **Unused** Resume builder binds seat tools without a proxy. `acp/v2.rs:73` [C1] |

## V2 session updates

| Message | Stability | Roger / Wilco | Pi-ACP | Cellar |
| --- | --- | --- | --- | --- |
| `v2 A>C upd agent_message` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Replaces answer text by ID; late text surfaces at idle. `v2.ts:245` [P1] | **Handles** Replaces text by ID, clears on null, keeps on omission. `acp/v2.rs:294` [C1] |
| `v2 A>C upd agent_message_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Appends text by message ID; collects late answers until idle. `v2.ts:241` [P1] | **Handles** Appends answer text by ID. `acp/v2.rs:289` [C1] |
| `v2 A>C upd agent_thought` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Replaces the thinking block by ID; text only. `v2.ts:245` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd agent_thought_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Appends text to thinking by message ID. `v2.ts:241` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd available_commands_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd compaction_summary_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd compaction_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd config_option_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Refreshes the peer's current options before the next configured local turn. Without explicit settings, selection still uses setup and setter replies. `v2.ts:119,211` [P3] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd cursor_update` | Preview draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd notice` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd plan_removed` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd plan_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd prompt_suggestions_update` | Preview draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd replay_complete` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No replay cursor; subscribes after setup. `v2.ts:239` [P1] | **Ignored** Drains setup replay; does not request replayFrom. `acp/v2.rs:119` [C1] |
| `v2 A>C upd session_info_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd session_message` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd session_message_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd session_rewound` | Preview draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd state_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Running or requires_action marks activity. Idle after insertion and activity ends the turn. A cancelled idle also aborts any pending Pi loan without echoing `session/cancel`. `v2.ts:185`, `connection.ts:173` [P3] | **Handles** Running or requires_action marks activity. Idle after insertion and activity ends foreground work. `acp/v2.rs:274` [C1] |
| `v2 A>C upd subagent_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd terminal_output_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd terminal_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd tool_call_content_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Ignored** No projection into the Pi turn. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd tool_call_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Shows remote tool status, not arguments or results. `v2.ts:239` [P1] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd token_usage` | Preview draft | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Unsupported** Does not negotiate or display this draft payload. Live context and cost come from usage_update. `v2.ts:51,168` [P2] | **Unsupported** No token usage negotiation or seat display. `acp/v2.rs:46` [C1] |
| `v2 A>C upd usage_update` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Displays** Shows context and session cost during the turn. Omitted fields persist across turns; null clears them. Not per-response usage. `v2.ts:168, usage.ts:12, index.ts:192` [P2] | **Activity** Signals seat activity; no content. `acp/v2.rs:268` [C1] |
| `v2 A>C upd user_message` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** Matches the prompt receipt ID to confirm insertion. `v2.ts:167` [P1] | **Handles** Checks the accepted ID to mark insertion. `acp/v2.rs:272` [C1] |
| `v2 A>C upd user_message_chunk` | Preview | **Relay** Forwards the payload. `lib.rs:297` [R1] | **Handles** A matching chunk also confirms insertion. `v2.ts:167` [P1] | **Handles** A matching chunk also marks insertion. `acp/v2.rs:273` [C1] |

## V2 retries

These are the [protocol's retry classes](https://agentclientprotocol.com/protocol/v2/overview.md#retrying-requests), not a promise that a client retries. They apply to the Preview catalog; the overview does not assign classes to draft RPCs.

| Class | Methods and notifications |
| --- | --- |
| Not retried | `initialize`, `session/cancel`, `$/cancel_request`, `session/update`, `elicitation/complete`, `auth/status_update` |
| Keyed | `session/prompt`: reuse the same `idempotencyKey` on the same session. A missing or forgotten key can insert the prompt again. |
| Duplicating | `session/new`: a retry can leave a second session behind. |
| Idempotent | `auth/login`, `auth/logout`, `auth/status`, `session/resume`, `session/set_config_option`, `session/list`, `session/close`, `session/delete`, `session/set_title`, `session/options`, `tool_call/cancel`, `terminal/cancel`, `session/request_permission`, `elicitation/create` |

## Updating this table

Change the affected cells with the implementation. Give each a status, observable behavior, file:line and stamp. Add a dated stamp for the verified code revision rather than moving an old stamp that other rows still cite. For a Roger or Cellar change, link its companion Pi-ACP update.

1. Run `npm run check` from the Pi-ACP root. The ACP step reads both schema exports for each version from the coding agent's installed SDK, plus the documented upstream differences. Missing, duplicate or unexpected keys, wrong stability and incomplete component cells fail the check.
2. On an SDK or spec change, run `node scripts/check-acp-coverage.mjs --upstream`. This reads the four upstream JSON schemas directly instead of applying the offline differences. Reconcile changes, update the offline differences and pinned schema link, and run both checks. Check method direction and kind, not just names: `mcp/message` carries a request one way and notifications the other.
3. Recheck behavior with the affected client or transport. The row check verifies inventory and evidence format, not runtime behavior.

At the revisions above, the base JSON catalogs match the v1 and v2 schema pages. Compared with SDK 2.15.0, both promote `session/options`; the upstream drafts add `token_usage` (distinct from `usage_update`) and omit v1 `session/rewind` and `session_rewound`.

To reproduce Roger's column, feed the [controlled relay check](https://github.com/JangMan-J/roger-wilco/tree/a6e39b43747ddaf8406349973b9d1621fa252b5f/tests/acp-coverage) the same keys as this table. From Pi-ACP, with the Roger checkout alongside it and Node, jq, roger and wilco on PATH:

```bash
keys=$(mktemp)
trap 'rm -f "$keys"' EXIT
node scripts/check-acp-coverage.mjs --keys > "$keys" &&
  KEYS="$keys" ../roger-wilco/tests/acp-coverage/run.sh
```

The [official TCK](https://agentclientprotocol.com/libraries/testing.md) drives a stdio **agent**. Its capability-dependent probes can skip behavior and do not check these two client implementations or this table. The [TCK snapshot](https://github.com/agentclientprotocol/acp-tck/tree/1429053848f43b40be6ee9f90747e205ca7e3199/src/tck) also lacks quota status and rewind messages in its vendored schemas. Use it to test agent behavior, not to enumerate the protocol.
