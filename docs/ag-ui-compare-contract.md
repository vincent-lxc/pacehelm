# PaceHelm AG-UI Compare Contract (`ag-ui-compare-v1`)

> Contract version: `ag-ui-compare-v1`  
> Baseline package version: `@pacehelm/core@0.5.5`

This document defines the wire contract between the `pacehelm.org/compare` client (and the local fallback UI served at `/ui`) and the local loopback bridge CLI:

```bash
npx @pacehelm/core compare
```

PaceHelm speaks the **AG-UI event stream** (`HTTP POST` in, `text/event-stream` SSE out) for both lanes (`raw` vs `pacehelm`), with zero backend proxy and zero server-side key custody.

## 1. CLI Options & Safe Output

```bash
npx @pacehelm/core compare [--port 4789] [--ag-ui-url <url>] [--ollama-url <url>] [--config <path>] [--acp <id>=<binary>] [--allow-non-readonly-cli] [--no-auto-probe-local] [--no-open] [--save-bundle <dir>] [--bundle-include-text] [--allow-origin <origin>]
npx @pacehelm/core regrade --bundle <dir> [--pricing <pricing.json>] [--tie-band <0..5>] [--weights <c,s,k>] [--out <report.json>] [--attach-scores <scores.json> --lane-map <lane-map.json> [--out-bundle <derived-dir>]]
```

- Always binds strictly to `127.0.0.1`. Any non-loopback bind host is rejected.
- `--ag-ui-url` and `--ollama-url` accept `http:` or `https:` URLs only and reject embedded credentials (`user:pass@host`).
- `--allow-origin` accepts `https://pacehelm.org` or loopback origins (`http://127.0.0.1:<port>`, `http://localhost:<port>`). Wildcards (`*`) and arbitrary third-party origins are rejected.
- `--config <path>` loads a host-side `compare.json` (default: `~/.config/pacehelm/compare.json` or `%APPDATA%\pacehelm\compare.json`, overridable via `PACEHELM_COMPARE_CONFIG`). Strict Zod schemas support `acp`, `cli`, and `openai-compatible` entries, accept `apiKeyEnv` only (plaintext keys and embedded URL credentials are rejected), and block hijack env vars.
- `--acp <id>=<binary>` registers any ACP-compatible stdio CLI (repeatable).
- `--allow-non-readonly-cli` explicitly unlocks discovered CLIs that lack native read-only flags and are not running over ACP. Without this flag, those entries stay visible as `available: false` and are rejected (`403`) on `POST /ag-ui/*`.
- `--no-auto-probe-local` disables automatic async probing of local model servers (Ollama `127.0.0.1:11434/api/tags` and LM Studio `127.0.0.1:1234/v1/models`). Generic ports such as `8080` and `8000` are never blind-scanned; opt in explicitly via `LLAMA_SERVER_URL`, `VLLM_BASE_URL`, or `compare.json`.
- `--no-open` disables automatic browser launch. By default, in interactive desktop terminals the CLI launches `http://127.0.0.1:<port>/pair` in the OS default browser (shell-free, strictly validated loopback URL with zero session tokens or `#hash` fragments in argv). It skips silently under `--no-open`, non-TTY / non-interactive runs, `CI`, SSH (`SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`), or headless Linux (missing `DISPLAY` and `WAYLAND_DISPLAY`), and writes a static fallback hint to `stderr` on launch failure without leaking raw OS errors or local paths.
- `--save-bundle <dir>` (default off) writes an append-only `pacehelm-compare-bundle-v1` directory (`0o700` dir, `0o600` files, rejecting symlinks, non-empty dirs, repository source dirs, and nested bundles). By default **no prompt or reply text is saved** (`includesText: false`); pass `--bundle-include-text` only when secret-redacted transcripts are explicitly required (`includesText: true`). On shutdown, the bridge stops accepting new requests (`503`), waits for active runs, drains the single write queue, `fsync`s `turns.jsonl`, computes `turnsSha256`, and atomically publishes `manifest.json` (returning a non-zero exit code on write failure).
- `pacehelm regrade` is dispatched strictly before bridge, network, browser, or credential initialization for offline deterministic re-evaluation (`inferenceCostUsd: 0`, `costBasis: "reference_estimate"`). It verifies `turnsSha256`, `turnCount`, `callsCount`, and global `callId` uniqueness (reported as SHA-256 consistency checking only — no external trust anchor). When attaching blind scores via `--attach-scores <scores.json> --lane-map <lane-map.json>`, it verifies canonical `lane-map.json` SHA-256 (covering Pass 2 lane swaps), enforces `r10-cap-v1` and `r10-tiebreak-v1` (3-pass median on dimension diff `> 1` or winner flip, else Pass 1/2 mean), requires per-dimension scores for `--weights`, allows `--tie-band` on complete paired overall scores (`|Δ| < tieBand` => tie, `0` stays tie), and outputs either a derived bundle (`--out-bundle`) or an atomic `manifest.json` update. Unpriced non-zero billable items or `partial`/`missing`/`anomaly` usage return `cost: null` with `unpricedItems[]` (never `$0`).
- Detected provider descriptors expose names, kinds, capabilities, and model IDs only. Session tokens, API keys, proxy credentials, and local absolute paths are never written to `stdout`, `stderr`, `/health`, bundle files, or SSE events.

## 2. Pairing & Security Model

1. **Loopback & DNS-rebinding defense**: Every request must carry a `Host` header matching `127.0.0.1:<port>` or `localhost:<port>` (`403` otherwise).
2. **One-time session token**: On startup, the bridge generates a 256-bit random token. It is handed to the browser strictly via URL `#hash` fragment from `GET /pair` (which is never transmitted to `pacehelm.org` servers):
   - Default auto-redirect: opening `GET /pair` loads the pure static script `/ui/pair.js` (`script-src 'self'`, zero inline scripts, zero token embedded in JS), which reads `#pair-public-link` and runs `window.location.replace(...)` to `https://pacehelm.org/compare/#bridge=http://127.0.0.1:<port>&token=<sessionToken>`. Passing `?manual=1` keeps the user on the interstitial page.
   - Local fallback link (Safari mixed-content safe): `http://127.0.0.1:<port>/ui#token=<sessionToken>`
   - Clients MUST read the `#hash` token into memory and immediately clear it with `window.history.replaceState(null, "", window.location.pathname + window.location.search)`.
3. **Constant-time auth**: All `POST /ag-ui/*` endpoints require `Authorization: Bearer <sessionToken>`, verified using SHA-256 + `crypto.timingSafeEqual`.
4. **Strict CORS & conditional Private Network Access (PNA)**:
   - Allowlist: `https://pacehelm.org`, `http://127.0.0.1:<port>`, `http://localhost:<port>`, plus validated `--allow-origin` entries.
   - `Access-Control-Allow-Private-Network: true` is emitted **only** when `Origin` is allowlisted **and** the request sends `Access-Control-Request-Private-Network: true`.
   - `GET /pair` and `GET /ui*` emit NO CORS headers, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and strict `Content-Security-Policy` (`script-src 'self'`, zero `'unsafe-inline'`). `GET /pair` (including `?manual=1`) additionally rejects cross-site `Sec-Fetch-Site` values (`403`), and `OPTIONS` on `/pair` or `/ui*` returns `403`.
5. **Subprocess isolation & cross-platform discovery**: Scans `PATH`, `path.dirname(process.execPath)`, and common user install directories (deduplicated by `realpath`, skipping relative and non-sticky world-writable POSIX dirs). On Windows, `.cmd`/`.bat` npm/pnpm shims are statically parsed to their JS entrypoint and invoked via Node with `shell: false`. Generic `agent` binaries are fingerprinted via `--version` before registering as Cursor CLI. Supported native read-only CLIs (`claude`, `codex`, `gemini`, `qwen`, `kimi`, `cursor-agent`/`agent`, `aider`) run with native read-only/plan flags; ACP CLIs (`opencode`, `copilot`, `kiro-cli`, `goose`, and `--acp <id>=<binary>`) use the zero-dependency `acp-client.ts` stdio bridge declaring zero `fs`/`terminal` capabilities and rejecting every `session/request_permission` request. Subprocesses run in per-run `0o700` temp dirs removed in `finally`, with a minimal env allowlist (XDG, Windows user dirs, proxy/CA vars; unconditionally blocking `NODE_OPTIONS`, `LD_*`, `DYLD_*`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`, etc.), proxy credential redaction, explicit timeouts (`SIGTERM` -> `SIGKILL`), and `1 MiB` stream caps.
6. **Request & response bounds**: Bridge JSON bodies are capped at `256 KiB` (`413`). Upstream HTTP/SSE responses are capped at `4 MiB` (SSE raw wire frames capped at `32 MiB` with `4 MiB` visible text limit) and local runtime probe responses at `256 KiB` with `redirect: "error"`. The loopback bridge sets `server.requestTimeout = 360_000` (`360s`) so it outlives the `300s` upstream streaming wall-clock cap.
7. **Forwarded model guard & server enforcement**: `forwardedProps.model` must match `/^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,127}$/` (rejecting leading `-`, whitespace, control chars, shell metacharacters, and values > 128 chars with `400`). Direct `POST /ag-ui/*` calls targeting any provider with `available: false` are rejected server-side with `403`.
8. **XSS prevention**: Clients must render model output and error text safely (`textContent` / escaped HTML, never `innerHTML`).

## 3. HTTP Endpoints

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/health` | None (CORS allowlist) | Returns `{ ok, contractVersion, packageVersion, capabilities: { rescan: true }, providers, replayScenarios }` with zero secrets or local paths. |
| `GET` | `/pair` | Same-origin / direct only | No-CORS interstitial with `#hash` links to `pacehelm.org/compare` and `/ui`; auto-redirects via static `/ui/pair.js` unless `?manual=1` is passed. |
| `GET` | `/ui/pair.js` | None (no CORS, strict CSP) | Pure static module (zero token) reading `#pair-public-link` and calling `window.location.replace` unless `?manual=1`. |
| `GET` | `/ui`, `/ui/compare.css`, `/ui/compare.js` | None (no CORS, strict CSP) | Local fallback dual-pane UI with model selector, read-only/locked badges, rescan button, and Safari / strict browser compatibility. |
| `POST` | `/ag-ui/providers/rescan` | `Bearer` token | Single-flight, cooldown-gated provider rescan atomically refreshing adapters, descriptors, and `secretValues` (`429` during cooldown). |
| `POST` | `/ag-ui/run` | `Bearer` token | Dispatches lane from `forwardedProps.lane` (`"raw" \| "pacehelm"`). Rejects `available: false` providers with `403`. Returns `text/event-stream`. |
| `POST` | `/ag-ui/raw` | `Bearer` token | Direct unrouted call to selected local provider (`403` if unavailable). Returns `text/event-stream`. |
| `POST` | `/ag-ui/pacehelm` | `Bearer` token | Runs unmodified `SessionLifecycleEngine` from `@pacehelm/core` around the selected provider with local/optional fast-model pre-turn judging, KV-cache-safe dual-axis routing (with per-model `400`/`422` effort downgrade), and an isolated empty workspace directory (`403` if unavailable). Returns `text/event-stream`. |
| `POST` | `/ag-ui/undo` | `Bearer` token | Calls `undoAutoFresh` for `{ threadId }`. Returns `{ ok, canUndoFresh }`. |
| `POST` | `/ag-ui/reset` | `Bearer` token | Clears both lanes' history and lifecycle snapshot for `{ threadId }`. Returns `{ ok: true }`. |

Backward-compatible optional fields on each `providers[]` descriptor:

- `transport`: `"http" | "cli-oneshot" | "acp-stdio" | "ag-ui-sse"`
- `source`: `"detected-cli" | "detected-runtime" | "env-api-key" | "config" | "cli-flag"`
- `readOnlyMode`: `"enforced" | "best-effort" | "unrestricted" | "stateless-api"`
- `supportsModelSelect`: `boolean`
- `unavailableReason`: `string` (present when `available: false`)

Disconnecting the client HTTP request aborts the active provider request or CLI subprocess via `AbortController`.

Live HTTP compare lanes (`raw` and `pacehelm`) pass `onDelta` and default to upstream SSE streaming across OpenAI-compatible/Ollama, Anthropic (`/v1/messages` `stream: true`), and Gemini (`:streamGenerateContent?alt=sse` with `x-goog-api-key` header only, never in query string), protected by dual-budget timeouts: an idle/stall watchdog resetting on every upstream chunk (including reasoning/thinking frames) and a total wall-clock cap (`min(max(idle * 4, 240s), 300s)` when `idle >= 10s`, scaling proportionally below `10s`). Non-`onDelta` auxiliary judge calls remain non-streaming JSON. Non-SSE JSON responses and empty/incomplete streams with zero emitted deltas fall back once to non-streaming JSON; partial streams that already emitted deltas never retry.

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
    "model": "gpt-4.1-mini",
    "pairId": "pair-1",
    "taskId": "task-1",
    "trialId": "trial-1"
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
- `providerUsage`: `null` or `{ inputTokens?, outputTokens?, totalTokens?, cachedInputTokens?, totalInputTokens?, uncachedInputTokens?, cacheWriteInputTokens?, cacheWriteBreakdown?: { ephemeral5mTokens?, ephemeral1hTokens? }, toolUsePromptTokens?, reasoningOutputTokens?, canonicalOutputTokens?, canonicalTotalTokens?, cacheHitRate?, usageSemantics?: "inclusive_prompt_tokens" | "exclusive_input_tokens" | "unknown", usageAnomaly?, sourceNote: "as reported by the provider for this run" }` (legacy v1 fields preserved per provider; unreported cache fields stay `undefined`, contradictory or non-integer counts set `usageSemantics: "unknown"` + `usageAnomaly` without clamping, and batch rates aggregate strictly as `ΣR / ΣI` with `cacheCoverage`).
- `forwardedProps`: `.strict()` object accepting optional `lane`, `providerId`, `model`, `scenarioId`, and correlation IDs `pairId`, `taskId`, `trialId` (`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`).
- `turnCount`: `number`
- `summaryNote`: `string | null`

### `pacehelm.compare.telemetry` (`CUSTOM` Event)

Starting in `@pacehelm/core@0.5.3`, each completed `raw` and `pacehelm` run emits one `CUSTOM` SSE frame named `"pacehelm.compare.telemetry"` immediately after `STATE_DELTA` so clients and offline evaluators can inspect actual routing and judge behavior without exposing prompts or credentials:

```json
{
  "type": "CUSTOM",
  "name": "pacehelm.compare.telemetry",
  "value": {
    "lane": "pacehelm",
    "requestedModel": "gpt-4.1-mini",
    "effectiveModel": "gpt-4.1-mini",
    "responseModel": "gpt-4.1-mini-2026-04-14",
    "effortRequested": "low",
    "effortApplied": true,
    "judgeSkipReason": "high_certainty",
    "judgeLatencyMs": null,
    "llmUsed": false,
    "certainty": "high"
  }
}
```

- `lane`: `"raw" | "pacehelm"`
- `requestedModel`: model requested for the turn (or provider default)
- `effectiveModel`: resolved model sent upstream after clean-boundary tier routing
- `responseModel`: model identifier returned by the upstream provider (falls back to `modelLabel`)
- `effortRequested`: `"low" | "medium" | "high" | null` (or provider-specific effort value)
- `effortApplied`: `boolean` — whether the requested effort parameter was accepted without single-retry downgrade
- `judgeSkipReason`: `string | null` — one of `"raw_lane" | "high_certainty" | "disabled" | "non_http_transport" | "aborted" | "cooldown" | "judge_failed" | "judge_failed_cooldown" | "layer0_skipped"`, or `null` when the auxiliary HTTP judge returns valid JSON and enters fusion
- `judgeLatencyMs`: `number | null` — auxiliary HTTP judge duration when called
- `llmUsed`: `boolean` — `true` only when the compact fast-model HTTP judge returns valid JSON and participates in fusion (on HTTP judge failure, timeout, or invalid JSON, `judgeLatencyMs` is still recorded while `llmUsed` stays `false`)
- `certainty`: `"low" | "medium" | "high" | null` — deterministic classifier certainty used by certainty-gated judge fusion

## 5. Provenance & Replay Rules

- Preset scenarios exported by `COMPARE_REPLAY_SCENARIOS` (`@pacehelm/core/ag-ui`) and returned in `/health` are **isomorphic** to live SSE event streams.
- Every preset scenario carries `provenance: "synthetic"`, `modelCalled: false`, `fixtureId`, `packageVersion: "0.5.5"`, and the badge `"Example replay · no model was called"` (`"预置回放 · 未调用模型"`).
- Replay scenarios never include fabricated savings percentages, speedup multipliers, or win/loss scores.
- Live runs carry `provenance: "live"` and report token counts only when returned by the provider, labeled `"as reported by the provider for this run"`.
- Scenario order:
  1. `ambiguous-bug-clarify` — read-only clarifying before first edit
  2. `mixed-difficulty-routing` — fast in-thread edits vs escalating at isolated boundaries
  3. `mid-thread-topic-shift-and-undo` — splitting unrelated tickets with Undo while keeping follow-ups in-thread
