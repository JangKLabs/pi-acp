# Environment Variables

Pi uses environment variables in three ways:

- Variables such as `PI_ACP_OFFLINE` configure the Pi process.
- Pi sets process markers so child processes can identify Pi as the launching agent.
- Commands run by the LLM-callable shell tools receive `PI_ACP_*` variables describing the current session.

Pi-ACP uses the `PI_ACP_` namespace. It does not read or set the old Pi variables. If you run both commands, keep each command's variables in its own namespace. Provider API-key variables keep their provider-defined names; see [Providers](providers.md#use-an-api-key-from-the-environment).

## Process Marker

The CLI and RPC entry points set two process markers:

- `AI_AGENT=pi` is a generic marker that lets tooling identify Pi as the agent that launched the process.
- `PI_ACP_CODING_AGENT=true` lets child processes distinguish Pi-ACP from stock Pi.

Child processes inherit both markers. Update shell wrappers and other tooling to look for `PI_ACP_CODING_AGENT` and the `PI_ACP_` session names below when launched by Pi-ACP. Pi-ACP does not clear any stock variables inherited from its launcher. The markers are not session-specific and are not set automatically when Pi-ACP is embedded through the SDK.

## Shell Tool Session Environment

Commands run by the `bash` and `powershell` tools receive the current Pi session state:

| Variable | Description |
|----------|-------------|
| `PI_ACP_SESSION_ID` | Current session ID |
| `PI_ACP_SESSION_FILE` | Absolute path to the current session JSONL file; unset for ephemeral sessions |
| `PI_ACP_PROVIDER` | Currently selected model provider |
| `PI_ACP_MODEL` | Currently selected model ID |
| `PI_ACP_REASONING_LEVEL` | Current effective reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The values are resolved when each command starts. Switching models or changing the reasoning level therefore affects the next shell command without restarting Pi. `PI_ACP_PROVIDER` and `PI_ACP_MODEL` identify the selected Pi model, not a different upstream model that a router may choose internally.

When asked which model or provider is running, inspect these variables instead of inferring the answer from the system prompt:

```bash
printf '%s/%s\n' "$PI_ACP_PROVIDER" "$PI_ACP_MODEL"
printf 'reasoning=%s session=%s\n' "$PI_ACP_REASONING_LEVEL" "$PI_ACP_SESSION_ID"
```

The session file can be inspected directly when the session is persistent:

```bash
if [ -n "$PI_ACP_SESSION_FILE" ]; then
  tail -n 1 "$PI_ACP_SESSION_FILE"
fi
```

These variables are injected into the LLM-callable `bash` and `powershell` tools. They are not injected into user-entered `!` or `!!` commands.

### Custom Shell Tools

Tools created with `createBashTool()` or `createPowerShellTool()` expose the session environment by default when registered with Pi. Injection happens before `spawnHook`, so a hook receives the variables in `ctx.env`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Disable session metadata independently of the spawn hook:

```typescript
const powershellTool = createPowerShellTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

When disabled, Pi removes inherited values for these variables so nested Pi processes do not expose stale parent-session metadata.

## Pi Process Configuration

These variables are read by Pi itself:

| Variable | Description |
|----------|-------------|
| `PI_ACP_CODING_AGENT_DIR` | Override the config directory; default is `~/.pi-acp/agent`; overridden by `--agent-dir` |
| `PI_ACP_CODING_AGENT_SESSION_DIR` | Override session storage; overridden by `--session-dir` |
| `PI_ACP_PACKAGE_DIR` | Override the package directory, useful for Nix/Guix store paths |
| `PI_ACP_OFFLINE` | Disable automatic startup network requests to `pi.dev`, including both latest-version checks and model catalog refreshes |
| `PI_ACP_SKIP_VERSION_CHECK` | Disable the `pi.dev` latest-version check on interactive start (does not stop model catalog refreshes) |
| `PI_ACP_SELF_UPDATE_COMMAND` | Command `pi-acp update` runs to update Pi-ACP, split on whitespace, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. Takes precedence over the `selfUpdateCommand` setting. See [Custom update command](cli.md#custom-update-command) |
| `PI_ACP_CODEMODE_MAX_WORKERS` | Maximum codemode workers alive at once across all sessions in the process; default `2`. Each worker's script may use up to 256 MB. Raise it when one process runs several sessions, such as in-process subagents. Further scripts wait for a free worker. See [Codemode](codemode.md) |
| `PI_ACP_CACHE_RETENTION` | Set to `long` for extended provider prompt caching where supported |
| `PI_ACP_SHARE_VIEWER_URL` | Override the base URL used by `/share` |
| `PI_ACP_RADIUS_GATEWAY` | Override the Radius gateway origin used by `/bug` uploads |
| `PI_ACP_CLEAR_ON_SHRINK` | Set to `1` to clear empty rows when rendered content shrinks; the `terminal.clearOnShrink` setting takes precedence. See [Settings](settings.md) |
| `PI_ACP_HARDWARE_CURSOR` | Set to `1` to show the hardware cursor; see [Terminal setup](terminal-setup.md) |
| `PI_ACP_CLIPBOARD_OSC52` | Set to `1` to also send copied text to the terminal with OSC 52 after the local clipboard write, as Pi does over SSH. Use it when a remote client reaches Pi without SSH variables, such as a multiplexer attached from another machine or a remote IDE daemon |
| `PI_ACP_HYPERLINKS` | Override OSC 8 hyperlink detection with `1`, `0`, or `auto` |
| `PI_ACP_PROGRAM_STATUS` | Override OSC 7501 program status detection: `1` always reports, `0` never reports; otherwise Pi reports only after the terminal confirms support. See [Terminal setup](terminal-setup.md#program-status) |
| `OSC7577_TOKEN` | Set by terminals that support OSC 7577 program resume, not by you. Pi reports how to resume the session and removes the variable from the environment of every process it starts. See [Terminal setup](terminal-setup.md#program-resume) |
| `PI_ACP_IMAGE_PROTOCOL` | Override inline image detection with `kitty`, `iterm2`, `none`, or `auto` |
| `PI_ACP_TRUE_COLOR` | Override truecolor detection with `1`, `0`, or `auto` |
| `PI_ACP_TUI_ESC_TIMEOUT` | How long to wait after a lone ESC before treating it as Escape, in milliseconds; defaults to `100` over SSH and `10` otherwise. Increase if Alt-key input is misread as Escape |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy outbound HTTP requests |

Provider credentials such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and provider-specific configuration are listed in [Providers](providers.md#use-an-api-key-from-the-environment).
