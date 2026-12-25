# Virtual Models

A virtual model can [stream a response itself](#extension-owned-streams) or pick a physical model for each request. Use a router to choose by task, cost, or conversation state. For example, a router can send quick questions to a small model and hard problems to a large one, while the user selects a single model.

Register virtual models from an [extension](extensions.md). They appear in `/model`, `--model`, scoped models, and settings like any other model. A virtual model can be listed under any provider, including one with physical models, such as `openai-codex/auto`.

## Pick a local ACPx model

With `roger` on `PATH`, open `/model` and search for a model or harness, for example `Gemini 4 Hydrogen`, `Grok` or `Muse`. The row shows the model name, harness and `[ACPx]` badge. Local targets need neither Wilco nor a separate `serve` process.

Pi runs `roger acp list --stream` at startup and when you open the picker. Pinned and cached models appear at once. The picker names the agents Roger is still checking and adds each one's models as it answers. For a signed-out agent it shows how to sign in. Closing the picker does not stop the check. Roger owns the launch commands, environment, cache and probes. Use `roger acp list --json --refresh` to reprobe, then reopen `/model`.

Select `ACPx/<id>`, for example `ACPx/claude/sonnet` or `ACPx/codex/gpt-6.3-astra`. Use the ID shown in the picker or the model column of `--list-models`. Replace `roger`, `ACP1` or `ACP2` in older selections with `ACPx`. Saved `acpx/<id>` selections still resolve without adding a second row. Codex lists base models, not a separate row for each reasoning effort.

Selecting `ACPx/agy/gemini-4-hydrogen`, for example, starts `roger acp open agy/gemini-4-hydrogen`. Pi speaks ACPv2 to Roger even when Roger adapts an ACPv1 agent. Pi checks model selection before prompting. A refusal or protocol mismatch stops the request rather than switching models.

## Discover ACPx agents

With Wilco running, start a discoverable agent:

```sh
roger acp serve --discoverable -- agy acp
```

At startup, `roger acp serve --discoverable` opens one probe session and publishes
the agent's model names and IDs. Run `/discover` in Pi, then open `/model` and
search for a model such as `gemini-4-hydrogen` under ACPx. Pi asks the agent
to select that model before sending your first prompt. When two listeners offer
the same model, the first keeps the short ID and the other gets a listener ID
prefix. Advertised IDs containing a slash also get a listener ID prefix.

Agents without a model list appear under ACPx and use the agent's default.
Restart the serving process to refresh its advertised list.

Run `/discover` to rescan immediately and list open offers. By default Pi scans
only `lfg.acpx` on your home peer and live paired peers. Wire ACPv1 and ACPv2
offers appear under the same provider. To find a server advertising only in
`lfg.acp1` or `lfg.acp2`, set `groups.acp1` or `groups.acp2` in `roger.json`.
Pi registers models only for live ACP advertisements. Selecting a model does not
claim the offer. Both Wilco endpoints need identity-targeted ACP connections.

Optional user settings in `~/.pi-acp/agent/roger.json`:

```json
{
  "identity": "session",
  "nick": "pi",
  "groups": { "acpx": "*.lfg.acpx" },
  "autoDiscover": true,
  "refreshSeconds": 30
}
```

Discovery creates one client identity per Pi session. Use `"shared"` to reuse one
across sessions, or specify an existing client ID. `autoDiscover` defaults to `false`.
The example opts into discovery at startup. Once discovery starts, Pi refreshes in
the background; set `refreshSeconds` to `0` for manual scans only. Set `cwd`
to an absolute directory on the agent host if the Pi working directory is not
valid there. Use `roger acp serve --discover-group` to advertise to a custom group.

## Use an ACP agent as a model

Set either or both environment variables before starting Pi. Pi displays both protocols as `<name> [ACPx]`. Direct ACPv1 agents require an explicit selection and do not add rows to `/model` or `--list-models`. Neither protocol needs a provider API key or backing model in Pi.

| Protocol | Environment variable | Selection | Turn ends when |
|---|---|---|---|
| ACPv2 | `PI_ACP_AGENTS` | `ACPx/<name>` | The agent echoes the inserted message and active foreground work returns to idle |
| ACPv1 | `PI_ACP_V1_AGENTS` | `acp-v1/<name>` | The agent replies to `session/prompt` with a stop reason |

For direct ACPv2 configuration, rename `PI_ACP2_AGENTS` to `PI_ACP_V2_AGENTS` and `PI_ACPX_AGENTS` to `PI_ACP_X_AGENTS`. Pi-ACP does not read the old names. Entries in `PI_ACP_X_AGENTS` take precedence over `PI_ACP_V2_AGENTS`, which takes precedence over `PI_ACP_AGENTS` for the same agent ID.

For direct ACPv2 agents, `acp/<name>` and `acpx/<name>` still work in saved sessions, settings and CLI arguments. Pi hides these aliases from the picker and `--list-models`. Both protocols accept the same launch settings, but `ACPx/worker` and `acp-v1/worker` select separate agents. A protocol mismatch fails the request without trying the other protocol.

To use a server on the same Wilco socket, set `peer` to `"local"` or the home peer's ID. Start Wilco, run `roger acp serve -- agy acp` in a separate terminal, then launch Pi:

```sh
env PI_ACP_V1_AGENTS='{"agy":{"peer":"local","cwd":"/work"}}' pi-acp --model acp-v1/agy
```

Pi starts `roger acp connect --local`. Wilco connects the two clients through `peer.sock` without pairing. The server starts a fresh agent for each connection. Use `PI_ACP_AGENTS` and `ACPx/<name>` for a v2 agent. Both clients need the same socket; the server, not Pi, chooses the program.

For a paired Wilco peer running `roger acp serve -- <agent> [args...]`, put `roger` on Pi's PATH. Replace the example ID with the peer's 64 lowercase hex digits. `cwd` is an absolute path **on the agent host**.

```sh
export PI_ACP_AGENTS='{"worker":{"peer":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","cwd":"/work"}}'
pi-acp --model ACPx/worker
```

Optional `dataDir` and `socket` are absolute paths on Pi's host, passed to `roger acp connect` as `--data-dir` and `--socket`.

For a local stdio agent, use `command` instead of `peer`. Pi launches the argument array directly, without a shell, on the first prompt. Only configure programs you trust. For example, to add an ACPv1 agent:

```sh
export PI_ACP_V1_AGENTS='{"worker":{"command":["agy","acp"],"cwd":"/work"}}'
pi-acp --model acp-v1/worker
```

Pi sends new user text, not its system prompt or previous transcript. The agent owns the conversation and executes its tools. Pi displays thought updates as thinking blocks, separately from the answer. Pi declines permission requests and delegates only explicitly configured MCP servers.

### Reopen an ACP session

Pi reuses the live connection between prompts. After an `end_turn` reply (ACP1) or idle update (ACP2), Pi saves the agent's session ID in the Pi session. When you reopen that conversation with the same model, launch command, working directory and MCP selections, Pi sends `session/resume` with fresh MCP registrations and checks the model again. The agent needs to retain the conversation on its host. ACP1 agents without resume support start a new session.

Forking, switching branches or changing the launch starts a fresh conversation. If the agent reports that the saved session is missing during setup, Pi starts a new one and sends only the new input. Other setup errors stop the request.

Cancelling sends `session/cancel`. Pi does not resubmit a prompt after an error or disconnect. A failed or cancelled turn leaves no saved session ID for the next prompt. Remote summaries and token accounting are not implemented.

## Selection and dispatch for physical models

A virtual model selects a model and a thinking level. A router maps that pair to a physical pair for each request:

```
selected (virtual model, virtual level)  ->  dispatched (physical model, physical level)
jev/auto:low                             ->  anthropic/claude-sonnet-4-5:high
```

The virtual thinking level is an input to the router. Its meaning is up to the router; it need not correspond to a reasoning budget.

Pi keeps the two pairs apart:

| | Selection | Dispatch |
|---|---|---|
| Recorded in | `model_change` and `thinking_level_change` entries | Each assistant message: `provider`, `api`, `model`, `thinkingLevel` |
| Visible as | `ctx.model`, `ctx.thinkingLevel`, `PI_ACP_MODEL`, `PI_ACP_REASONING_LEVEL`, `/model` | The assistant message of each response |

Providers only receive physical models. Assistant messages name the physical model, so replaying a conversation across different physical models works the same as after a manual model switch. Resuming a session restores the virtual selection from its latest `model_change` entry. If the virtual model is no longer registered, Pi falls back to the physical model that answered last.

In interactive mode, the footer shows the routed model next to the selection, for example `auto • high → gpt-5.6-luna • medium`. `/session` lists the cost for each physical model.

Context usage uses the limits of the physical model that produced the latest response, even if that response came before switching to the virtual model. Without such a response, it uses the limits declared on the virtual model, if any. Compaction checks the same limits, and again the limits of the model each request is routed to. If that model's context window is too small for the conversation, Pi compacts before sending the request; the route stays as the router chose it.

## Register a virtual model

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    thinkingLevels: ["low", "high"],
    route(request, ctx) {
      // Tool follow-ups and retries stay on the model that handled the turn.
      const sticky = request.failed ?? request.previous;
      if (request.reason !== "user" && sticky) {
        return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "medium" };
      }
      const id = request.thinkingLevel === "high" ? "claude-sonnet-4-5" : "claude-haiku-4-5";
      return { model: ctx.modelRegistry.find("anthropic", id)!, thinkingLevel: "medium" };
    },
  });
}
```

- `provider` is the provider the model is listed under. It can be any provider ID. A provider can list several virtual models next to its physical ones. On a physical provider, the virtual model is available when that provider has credentials. Under an ID that no provider uses, it is always available.
- `id` must not be the ID of a physical model of that provider. If a catalog refresh later adds a physical model with the same ID, the virtual model hides it.
- `label` adds a searchable source label. The picker shows the model name with that label and the full ID in the detail line.
- `explicitOnly` excludes a model from automatic startup fallback, the unscoped picker, `--list-models`, RPC `get_available_models` and `ctx.modelRegistry.getAvailable()`. Saved defaults and explicit selections still work. Extensions can use `find()` or `getAll()` to access these routes.
- `thinkingLevels` lists the levels offered for selection. It defaults to `["off"]`.
- `contextWindow` and `maxTokens` are shown before the first response. Unset limits are unknown.
- `input` lists the input types offered for selection. It defaults to text and images; physical models without image support receive placeholders.

Registration follows the same queuing and reload rules as `pi.registerProvider()`. Registering the same provider and ID again replaces the virtual model. `pi.unregisterVirtualModel(provider, id)` removes it; `pi.unregisterProvider()` does not. SDK code can register one without an extension: `modelRuntime.registerVirtualModel(definition)`.

## Route requests

`route(request, ctx)` runs before every request made with the virtual model and returns `{ model, thinkingLevel }`. The model can be any physical model in the catalog whose provider has credentials; look it up with `ctx.modelRegistry`. A virtual model cannot route to another virtual model. Pi clamps the thinking level to the returned model.

| Field | Meaning |
|---|---|
| `model`, `thinkingLevel` | The selected virtual model and level |
| `reason` | Why the request is made, see below |
| `previous` | Physical model and thinking level of the latest successful response in `messages` |
| `failed` | For `retry`: physical model, thinking level, and assistant `message` of the failed request, which `messages` no longer contains. The message carries `stopReason` and `errorMessage`. Absent when routing itself failed |
| `state` | Router state last returned on this session branch, see below |
| `messages` | The conversation for this request, including system messages |
| `signal` | Abort signal of the request |

| `reason` | Request |
|---|---|
| `user` | First request after a new prompt, queued instruction or follow-up. An instruction already inserted into a running stream does not start another request. |
| `continuation` | Any other request in the agent loop, such as after tool results or extension messages |
| `retry` | Automatic retry after a failed request, including after compaction for a context overflow |
| `direct` | Request made outside the agent loop, such as a compaction summary or an extension calling `ctx.modelRegistry.streamSimple()` |

Returning `previous` for `continuation` and `failed` for `retry` keeps prompt caches and thinking signatures valid. Switching models between turns is allowed but loses the prompt cache. A retry can also switch to another model, for example when `failed.message.errorMessage` reports that a provider is overloaded or the context overflowed.

If `route()` throws, targets an unconfigured physical provider or returns a virtual model without a stream, the request ends with an error response.

## Extension-owned streams

For a conversational request, a router may return `{ model: request.model, thinkingLevel, stream }`. Use the selected model object itself. Pi calls `stream(messages, signal)` once for this request, after context transforms but before converting custom messages to provider input. No provider credentials are resolved. For `reason: "direct"` (including summaries), return a physical target or throw.

Return an `AssistantMessageEventStream` and use the selected model's `api`, `provider` and `id` on the assistant message. End with a `done` or `error` event. Set `retryable: false` on errors when resubmission could duplicate work. Pi executes `toolCall` blocks locally, so report tools already running elsewhere through the UI instead. See the [ACP extension](../src/extensions/acp/index.ts).

When the peer behind the stream owns its own tool loop, a local tool boundary is not a place where new user input can join the request in flight. Return `deferSteering: true` to keep queued steering messages in the queue across the tool calls of that request. They are delivered as the next request after a reply ends without a tool call, or when the run ends.

## Commit while idle

Any extension can call `ctx.commitIdleBoundary?.(drafts)` with the same `SessionBoundaryDraft[]` used at turn boundaries. Pi appends the entries, refreshes the context and emits `entry_appended` without starting a run. A busy session, prompt preflight or compaction returns `false` without writing. A host without this method returns `undefined` through optional chaining.

## Keep routing state

`route()` can return `state` next to the model. Pi stores it on the session branch and passes it back as `request.state` on later requests. Use it for decisions the transcript does not record, such as classifier results or a routing phase:

```typescript
pi.registerVirtualModel<{ phase: "plan" | "build" }>({
  provider: "router",
  id: "phased",
  name: "Phased",
  route(request, ctx) {
    const state = request.state ?? { phase: "plan" };
    const id = state.phase === "plan" ? "claude-opus-4-5" : "claude-haiku-4-5";
    return { model: ctx.modelRegistry.find("anthropic", id)!, thinkingLevel: "medium", state };
  },
});
```

- State must be JSON-serializable. Returning `undefined` or `request.state` itself keeps the current state.
- Pi stores any other returned object as new state, before the request is sent, even when it equals the current state. Return a new object only when the state changes. The state stays stored if the request later fails.
- State follows the session tree, so forks and `/tree` navigation see the state of their branch. It survives compaction.
- `direct` requests have no state, and Pi ignores state they return.

The transcript already records the selection and every dispatched model, and `ctx.sessionManager.getBranch()` exposes both.

Routers can call other models through `ctx.modelRegistry`, for example `ctx.modelRegistry.classify()` with a classifier model from `ctx.modelRegistry.findOfType("classifier", provider, id)`. The call adds latency before the first token of the turn.

See [`jev-router.ts`](../examples/extensions/jev-router.ts) for a complete router. It plans on a strong OpenAI Codex model chosen by the Jev classifier, lets that model make the first edit, and then switches once to a cheaper model, accepting a single prompt-cache miss. It keeps the phase as router state.
