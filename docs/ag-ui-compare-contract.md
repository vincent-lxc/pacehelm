# PaceHelm AG-UI Compare Contract (`ag-ui-compare-v1`)

> Contract version: `ag-ui-compare-v1`  
> Baseline package version: `@pacehelm/core@0.3.2` (release version bump handled separately)

This document defines the wire contract between the `pacehelm.org/compare` client (and the local fallback UI served at `/ui`) and the local loopback bridge CLI:

```bash
npx @pacehelm/core compare
```

PaceHelm speaks the **AG-UI event stream** (`HTTP POST` in, `text/event-stream` SSE out) for both lanes (`raw` vs `pacehelm`), with zero backend proxy and zero server-side key custody.

## 1. CLI Options & Safe Output

```bash
npx @pacehelm/core compare [--port 4789] [--ag-ui-url <url>] [--ollama-url <url>] [--allow-origin <origin>]
```

- Always binds strictly to `127.0.0.1`. Any non-loopback bind host is rejected.
- `--ag-ui-url` and `--ollama-url` accept `http:` or `https:` URLs only and reject embedded credentials (`user:pass@host`).
- `--allow-origin` accepts `https://pacehelm.org` or loopback origins (`http://127.0.0.1:<port>`, `http://localhost:<port>`). Wildcards (`*`) and arbitrary third-party origins are rejected.
- Detected provider descriptors expose names, kinds, and default models only. Session tokens and API keys are never written to `stdout`, `stderr`, or SSE events.

## 2. Pairing & Security Model

1. **Loopback & DNS-rebinding defense**: Every request must carry a `Host` header matching `127.0.0.1:<port>` or `localhost:<port>` (`403` otherwise).
2. **One-time session token**: On startup, the bridge generates a 256-bit random token. It is handed to the browser strictly via URL `#hash` fragment from `GET /pair` (which is never transmitted to `pacehelm.org` servers):
   - Primary link: `https://pacehelm.org/compare/#bridge=http://127.0.0.1:<port>&token=<sessionToken>`
   - Local fallback link (Safari mixed-content safe): `http://127.0.0.1:<port>/ui#token=<sessionToken>`
   - Clients MUST read the `#hash` token into memory and immediately clear it with `window.history.replaceState(null, "", window.location.pathname + window.location.search)`.
3. **Constant-time auth**: All `POST /ag-ui/*` endpoints require `Authorization: Bearer <sessionToken>`, verified using SHA-256 + `crypto.timingSafeEqual`.
4. **Strict CORS & conditional Private Network Access (PNA)**:
   - Allowlist: `https://pacehelm.org`, `http://127.0.0.1:<port>`, `http://localhost:<port>`, plus validated `--allow-origin` entries.
   - `Access-Control-Allow-Private-Network: true` is emitted **only** when `Origin` is allowlisted **and** the request sends `Access-Control-Request-Private-Network: true`.
   - `GET /pair` and `GET /ui*` emit NO CORS headers, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and strict `Content-Security-Policy` (no inline script execution). `GET /pair` additionally rejects cross-site `Sec-Fetch-Site` values (`403`).
5. **Subprocess isolation**: `claude` and `codex` CLI adapters run with `shell: false`, read-only sandbox flags (`--permission-mode plan` / `--sandbox read-only`), a per-run temporary working directory deleted in `finally`, a minimal env allowlist, explicit timeout (`SIGTERM` -> `SIGKILL`), and 1 MiB stream caps.
6. **Request & response bounds**: Bridge JSON bodies are capped at `256 KiB` (`413`). Upstream HTTP/SSE responses are capped at `4 MiB` with `redirect: "error"`.
7. **XSS prevention**: Clients must render model output and error text safely (`textContent` / escaped HTML, never `innerHTML`).

## 3. HTTP Endpoints

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/health` | None (CORS allowlist) | Returns `{ ok, contractVersion, packageVersion, providers, replayScenarios }` with zero secrets. |
| `GET` | `/pair` | Same-origin / direct only | No-CORS interstitial with `#hash` links to `pacehelm.org/compare` and `/ui`. |
| `GET` | `/ui`, `/ui/compare.css`, `/ui/compare.js` | None (no CORS, strict CSP) | Local fallback dual-pane UI (Safari / strict browser compatibility). |
| `POST` | `/ag-ui/run` | `Bearer` token | Dispatches lane from `forwardedProps.lane` (`"raw" \| "pacehelm"`). Returns `text/event-stream`. |
| `POST` | `/ag-ui/raw` | `Bearer` token | Direct unrouted call to selected local provider. Returns `text/event-stream`. |
| `POST` | `/ag-ui/pacehelm` | `Bearer` token | Runs unmodified `SessionLifecycleEngine` from `@pacehelm/core` around the selected provider. Returns `text/event-stream`. |
| `POST` | `/ag-ui/undo` | `Bearer` token | Calls `undoAutoFresh` for `{ threadId }`. Returns `{ ok, canUndoFresh }`. |
| `POST` | `/ag-ui/reset` | `Bearer` token | Clears both lanes' history and lifecycle snapshot for `{ threadId }`. Returns `{ ok: true }`. |

Disconnecting the client HTTP request aborts the active provider request or CLI subprocess via `AbortController`.

## 4. AG-UI Event Stream Schema

Request body (`AgUiRunInputSchema`):

```json
{
  "threadId": "compare-thread-1",
  "runId": "run-1",
  "messages": [{ "role": "user", "content": "login sometimes 500s" }],
  "forwardedProps": {
    "lane": "pacehelm",
    "providerId": "openai",
    "model": "gpt-4.1-mini"
  }
}
```

SSE frame format:

```text
data: {"type":"RUN_STARTED","threadId":"...","runId":"..."}

data: {"type":"STATE_SNAPSHOT","snapshot":{...}}

data: {"type":"TEXT_MESSAGE_START","messageId":"...","role":"assistant"}

data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"...","delta":"..."}

data: {"type":"TEXT_MESSAGE_END","messageId":"..."}

data: {"type":"STATE_DELTA","delta":[{"op":"replace","path":"/modelCalled","value":true}]}

data: {"type":"RUN_FINISHED","threadId":"...","runId":"..."}
```

Supported event types: `RUN_STARTED`, `TEXT_MESSAGE_START`, `TEXT_MESSAGE_CONTENT`, `TEXT_MESSAGE_END`, `STATE_SNAPSHOT`, `STATE_DELTA`, `CUSTOM`, `RUN_FINISHED`, `RUN_ERROR`.

### `CompareLaneState` Fields

- `lane`: `"raw" | "pacehelm"`
- `provenance`: `"synthetic" | "live"`
- `modelCalled`: `boolean`
- `phase`: lifecycle phase (`"direct"`, `"clarifying"`, etc.)
- `action`: decision action (`"passthrough"`, `"enter_clarifying"`, `"auto_fresh"`, `"spawn_isolated"`, etc.)
- `readOnly`: `boolean`
- `freshStarted`: `boolean`
- `canUndoFresh`: `boolean`
- `tier`: `string | null`
- `effort`: `string | null`
- `contextBoundary`: `"same_thread" | "fresh_turn" | "isolated_workspace"`
- `modelLabel`: `string | null`
- `durationMs`: `number | null`
- `providerUsage`: `null` or `{ inputTokens?, outputTokens?, totalTokens?, cachedInputTokens?, sourceNote: "as reported by the provider for this run" }`
- `turnCount`: `number`
- `summaryNote`: `string | null`

## 5. Provenance & Replay Rules

- Preset scenarios exported by `COMPARE_REPLAY_SCENARIOS` (`@pacehelm/core/ag-ui`) and returned in `/health` are **isomorphic** to live SSE event streams.
- Every preset scenario carries `provenance: "synthetic"`, `modelCalled: false`, `fixtureId`, `packageVersion: "0.3.2"`, and the badge `"Example replay · no model was called"` (`"预置回放 · 未调用模型"`).
- Replay scenarios never include fabricated savings percentages, speedup multipliers, or win/loss scores.
- Live runs carry `provenance: "live"` and report token counts only when returned by the provider, labeled `"as reported by the provider for this run"`.
- Scenario order:
  1. `ambiguous-bug-clarify` — read-only clarifying before first edit
  2. `mixed-difficulty-routing` — fast in-thread edits vs escalating at isolated boundaries
  3. `mid-thread-topic-shift-and-undo` — splitting unrelated tickets with Undo while keeping follow-ups in-thread
