# Plan: zcode-acp — ACP adapter for the ZCode CLI

## Spec

An Agent Client Protocol (ACP) agent that lets any ACP host (T3 Code, Zed) drive the
ZCode CLI as a coding agent. One adapter process serves one host over stdio.

In scope (v1):

- ACP lifecycle: `initialize`, `newSession`, `prompt`, `cancel`, `stop`, `loadSession` (best effort).
- Model listing and switching: `session/setSessionModel`, `session/setSessionMode`.
- Turn streaming: zcode events mapped to ACP `session/update` (message chunks, tool calls,
  plan, turn completion).
- Server-to-client requests from zcode answered with safe defaults.
- One wrapper script so hosts can launch it without Node path knowledge.

Out of scope (v1): file edits through ACP `fs/*` methods (zcode edits files itself), audio,
image content blocks, embedded resource links beyond plain text, multi-agent fan-out.

Success criteria:

1. A scripted ACP client completes `initialize` → `newSession` → `prompt` → streamed
   `session/update` chunks → final turn end against a real zcode app-server.
2. T3 Code can add the adapter as a Local ACP command and run one real turn on GLM.

## Verified facts (probe results, 2026-11-16)

These are measured, not assumed. Re-verify in Task 1 fixtures; report deltas as findings.

1. Binary. The CLI core is `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`
   (version 0.17.1). It MUST run under the app's Electron runtime:
   `ELECTRON_RUN_AS_NODE=1 /Applications/ZCode.app/Contents/MacOS/ZCode zcode.cjs app-server`.
   Under system Node (v22.14.0) the session SQLite migration fails with
   "Migration transaction ownership mismatch" (node:sqlite behavior differs).
2. Framing. Newline-delimited JSON. Requests are `{"id":<number>,"method":<string>,"params":<object>}`
   with NO `jsonrpc` key (unrecognized key error). Notifications have no `id`.
   The server sends its own requests with string ids like `"server-1"`; the client must reply
   `{"id":"server-1","result":{...}}`.
3. Methods seen in bundle (grep of `"<ns>/<name>"` strings): `session/create`, `session/resume`,
   `session/list`, `session/send`, `session/stop`, `session/setMode`, `session/setModel`,
   `session/setThoughtLevel`, `session/subscribe`, `session/events`, `session/messages`,
   `session/read`, `session/close`, `session/fork`, `session/compact`, `session/goal`,
   `session/usage`, `session/subagents`, `session/cancelBackgroundTask`,
   `session/requestRuntimePreferences`, `mcp/*`, `tools/*`, `subagents/readRuntimeConfig`.
4. `session/create` params: `{"workspace":{"workspacePath":<abs path>,"workspaceKey":<string>}}`.
   Both keys required (Zod validated). Response arrives as a normal result; lifecycle arrives
   as notifications `session/lifecycle/changed` with `state` starting/stopping/unloaded.
5. Server requests the client must answer: observed `session/requestRuntimePreferences`
   `{"sessionId":...,"scope":"runtime-materialization"}`. Expected result shape TBD in Task 1.
6. State. DB path is hard-coded `~/.zcode/cli/db/db.sqlite` via `os.homedir()`; `HOME` override
   relocates it. Concurrent access with the running desktop app worked in probes using the
   Electron runtime. Credentials live in `~/.zcode/v2/credentials.json` (encrypted, Keychain
   service "ZCode Credential Encryption") — launching with the real `HOME` shares the login.

## Domain model

Bridge, one ACP session maps to one zcode session:

```
AcpSession {                    // adapter-side record
  acpSessionId: string          // uuid v4, issued by adapter
  zcodeSessionId: "sess_..."    // from session/create result
  cwd: string                   // workspacePath; workspaceKey = cwd
  model: string | null          // last requested model id
  turnActive: boolean           // a prompt is in flight
}
```

Adapter = a table of AcpSessions + two pumps:

- Request pump: ACP method call → zcode request → resolve ACP call with result.
- Event pump: zcode notifications filtered by zcodeSessionId → mapped to
  `session/update` notifications on the matching ACP session.
- Server-request answerer: any `id` starting `"server-"` gets a default result
  (Task 1 extracts shapes; unknown requests get `{}` and a log line).

Mapping table (fill exact payload keys from fixtures):

| ACP | zcode |
|---|---|
| `newSession {cwd}` | `session/create {workspace:{workspacePath:cwd, workspaceKey:cwd}}` |
| `prompt {contentBlocks}` | `session/send` (text concat of text blocks) |
| `cancel` / `stop` | `session/stop {sessionId}` |
| `setSessionModel` | `session/setModel` |
| `session/update` (agent_message_chunk) | zcode text delta events |
| `session/update` (tool_call / tool_call_update) | zcode tool events |
| `session/update` (plan) | zcode todo/plan events (drop if none) |
| turn end (prompt reply resolves) | zcode turn/stop event |

## Global constraints

- Node ESM, no transpile step. Runtime deps: `@agentclientprotocol/sdk` (verify current API
  from the package itself, pinned exact version) and nothing else for v1.
- The adapter never mutates files outside its own directory and zcode's own state.
- Launch wrapper must be runnable as a T3 "Local ACP command": a single executable path with
  zero required args.
- Every zcode→client request must be answered within 2s or answered `{}`; a hung zcode must
  never hang ACP.
- Errors surface as ACP JSON-RPC errors, never as silent stream closes. Log to stderr.

## Tasks

### Task 1: Protocol fixture extraction
Write `scripts/probe.mjs`: spawns zcode app-server (Electron runtime), performs
create → subscribe → send("Reply with exactly: PONG") → stop, records every inbound line to
`fixtures/turn.jsonl`, exits 0. Run it. Extract from the fixture: exact `session/send` params
shape, event notification names + payload shapes for text deltas, tool calls, turn end, and
the expected result for `session/requestRuntimePreferences`. Write findings to
`fixtures/PROTOCOL.md` with copy-pasted sample lines. Do not implement the adapter yet.
Tests: probe.mjs run leaves a non-empty fixtures/turn.jsonl containing a `session/send`
line and one text-delta event line.

### Task 2: Adapter skeleton with ACP handshake
`src/main.mjs` (bin via package.json `bin.zcode-acp`): reads ACP on stdio using
@agentclientprotocol/sdk; implements `initialize` (agentCapabilities: loadSession true,
promptCapabilities minimal) and `newSession` (spawns zcode via a `spawnZcode()` helper in
`src/zcode-process.mjs`, calls session/create, stores AcpSession, replies with models list
from Task 1 fixture or `ACP_GLM_MODELS` default list). Errors map to ACP JSON-RPC errors.
Tests: in-process scripted ACP client (stdio pair) asserts initialize + newSession round
trip; zcode spawned with fake script via env override `ZCODE_ACP_ZCODE_CMD` for tests.

### Task 3: Turn bridge
Implement `prompt`, `cancel`, event pump and mapping per the table; answer server requests;
resolve the prompt call on turn end. Tests (fake zcode script): prompt round trip streams
two text chunks and completes; cancel resolves prompt with `cancel` stop reason; unknown
server request gets `{}` answered and adapter stays alive.

### Task 4: Live smoke test + wrapper + docs
`zcode-acp.sh` wrapper (exec node with this package's main; uses `ELECTRON_RUN_AS_NODE` +
app paths overridable by env, defaults per Verified facts). README.md: install, T3 Code
"Local ACP command" fields (command path, args empty, display name), model ids, known
limitations. Live smoke script `scripts/smoke.mjs`: full real turn asserting streamed text
contains "PONG" and exit code 0 (skipped when zcode missing). Tests: smoke passes against
the real zcode; README verified by following it once.

## Risk notes

- The @agentclientprotocol/sdk API is not verified yet; Task 2 implementer must read the
  installed package's d.ts and note deviations as findings (allowed: adjust code to SDK
  reality; the plan's ACP-side shapes are the contract).
- If zcode requires subscribe before events flow, Task 1 records it; Task 3 relies on the
  fixture, not assumptions.
- Electron binary path changes with app updates; the wrapper resolves
  `/Applications/ZCode.app` but honors `ZCODE_ACP_APP_BUNDLE` override.
