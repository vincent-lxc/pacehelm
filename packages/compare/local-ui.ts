import { DEFAULT_ALLOWED_ORIGIN, escapeHtml } from "./security.ts";

export function renderPairPageHtml(params: {
  port: number;
  sessionToken: string;
  publicBaseUrl?: string;
}): string {
  const baseUrl = (params.publicBaseUrl ?? DEFAULT_ALLOWED_ORIGIN).replace(/\/+$/, "");
  const bridgeUrl = `http://127.0.0.1:${params.port}`;
  const hashPayload = `bridge=${encodeURIComponent(bridgeUrl)}&token=${encodeURIComponent(params.sessionToken)}`;
  const publicHref = `${baseUrl}/compare/#${hashPayload}`;
  const fallbackHref = `/ui#token=${encodeURIComponent(params.sessionToken)}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PaceHelm Compare — Local Bridge Pairing</title>
  <link rel="stylesheet" href="/ui/compare.css" />
</head>
<body class="pair-body">
  <main class="pair-card">
    <p class="eyebrow">Local Bridge Ready · 127.0.0.1:${escapeHtml(String(params.port))}</p>
    <h1>Pair your local AI with PaceHelm</h1>
    <p class="muted">Your session token travels only in the URL fragment (#hash) and is never sent to pacehelm.org servers.</p>
    <div class="cta-row">
      <a class="btn btn-primary" href="${escapeHtml(publicHref)}">Open pacehelm.org/compare</a>
      <a class="btn btn-secondary" href="${escapeHtml(fallbackHref)}">Open local fallback UI</a>
    </div>
    <p class="hint">If your browser blocks HTTPS pages from contacting 127.0.0.1 (for example in Safari), use the local fallback UI above.</p>
  </main>
</body>
</html>
`;
}

export function renderLocalUiHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PaceHelm Local Compare UI</title>
  <link rel="stylesheet" href="/ui/compare.css" />
</head>
<body>
  <header class="top-bar">
    <div>
      <strong>PaceHelm Compare</strong>
      <span id="status-badge" class="badge">Connecting...</span>
    </div>
    <div class="controls-inline">
      <select id="provider-select" aria-label="Provider"></select>
      <button id="reset-btn" type="button" class="btn btn-secondary">Reset thread</button>
    </div>
  </header>

  <main class="workspace">
    <section class="toolbar">
      <div class="mode-row">
        <button id="mode-replay" type="button" class="btn btn-secondary" aria-pressed="true">Example replay · no model was called</button>
        <button id="mode-live" type="button" class="btn btn-primary" aria-pressed="false">Live · your key · this browser</button>
      </div>
      <div id="scenario-row" class="scenario-row"></div>
    </section>

    <form id="prompt-form" class="prompt-form">
      <input id="prompt-input" type="text" placeholder="Enter a prompt to compare Raw AI vs +PaceHelm..." autocomplete="off" />
      <button id="send-btn" type="submit" class="btn btn-primary">Run turn</button>
    </form>

    <section class="grid-lanes">
      <article class="lane-card" id="lane-raw">
        <div class="lane-head">
          <h2>Raw AI</h2>
          <span id="raw-meta" class="meta-pill">Idle</span>
        </div>
        <div id="raw-log" class="lane-log"></div>
      </article>
      <article class="lane-card lane-accent" id="lane-pacehelm">
        <div class="lane-head">
          <h2>+ PaceHelm</h2>
          <span id="ph-meta" class="meta-pill">Idle</span>
        </div>
        <div id="ph-actions" class="lane-actions"></div>
        <div id="ph-log" class="lane-log"></div>
      </article>
    </section>
  </main>

  <script type="module" src="/ui/compare.js"></script>
</body>
</html>
`;
}

export const LOCAL_UI_CSS = `:root {
  color-scheme: light;
  --bg: #f8fafc;
  --card: #ffffff;
  --ink: #0f172a;
  --muted: #475569;
  --line: #cbd5e1;
  --accent: #0f766e;
  --accent-bg: #f0fdfa;
  --primary: #1d4ed8;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--ink);
}
.pair-body {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
}
.pair-card {
  max-width: 560px;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 28px;
}
.eyebrow {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--primary);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.muted, .hint { color: var(--muted); line-height: 1.5; }
.hint { font-size: 13px; margin-bottom: 0; }
.cta-row, .mode-row, .scenario-row, .controls-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid var(--line);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  background: var(--card);
  color: var(--ink);
}
.btn-primary {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.top-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 14px 20px;
  background: var(--card);
  border-bottom: 1px solid var(--line);
}
.workspace {
  max-width: 1240px;
  margin: 0 auto;
  padding: 20px;
}
.toolbar {
  display: grid;
  gap: 10px;
  margin-bottom: 14px;
}
.badge, .meta-pill {
  display: inline-block;
  margin-left: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  background: #e2e8f0;
  color: var(--ink);
}
.prompt-form {
  display: flex;
  gap: 8px;
  margin-bottom: 16px;
}
.prompt-form input {
  flex: 1;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  font-size: 14px;
}
.grid-lanes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
@media (max-width: 760px) {
  .grid-lanes { grid-template-columns: 1fr; }
}
.lane-card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 14px;
  min-width: 0;
}
.lane-accent {
  border-color: var(--accent);
  background: var(--accent-bg);
}
.lane-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.lane-head h2 { margin: 0; font-size: 16px; }
.lane-log {
  display: grid;
  gap: 8px;
  min-height: 220px;
}
.msg {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px;
  background: #fff;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 14px;
  line-height: 1.45;
}
.msg-user { background: #f1f5f9; }
.msg-note { font-size: 12px; color: var(--muted); }
`;

export const LOCAL_UI_JS = `const statusBadge = document.getElementById("status-badge");
const providerSelect = document.getElementById("provider-select");
const resetBtn = document.getElementById("reset-btn");
const modeReplayBtn = document.getElementById("mode-replay");
const modeLiveBtn = document.getElementById("mode-live");
const scenarioRow = document.getElementById("scenario-row");
const promptForm = document.getElementById("prompt-form");
const promptInput = document.getElementById("prompt-input");
const rawMeta = document.getElementById("raw-meta");
const phMeta = document.getElementById("ph-meta");
const rawLog = document.getElementById("raw-log");
const phLog = document.getElementById("ph-log");
const phActions = document.getElementById("ph-actions");

const hashParams = new URLSearchParams(window.location.hash.slice(1));
const sessionToken = hashParams.get("token") || "";
if (window.location.hash) {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

let mode = "replay";
let threadId = "local-ui-thread-1";
let scenarios = [];
let runCounter = 0;

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function appendMessage(container, roleClass, text) {
  const el = document.createElement("div");
  el.className = "msg " + roleClass;
  el.textContent = text;
  container.appendChild(el);
  return el;
}

function formatStateMeta(state) {
  const parts = [];
  if (state.provenance === "synthetic") parts.push("Example replay");
  else parts.push("Live");
  if (state.readOnly) parts.push("read-only");
  if (state.freshStarted) parts.push("fresh boundary");
  if (state.contextBoundary && state.contextBoundary !== "same_thread") parts.push(state.contextBoundary);
  if (state.tier) parts.push("tier:" + state.tier);
  if (state.modelLabel) parts.push(state.modelLabel);
  if (state.providerUsage && typeof state.providerUsage.totalTokens === "number") {
    parts.push(state.providerUsage.totalTokens + " tok (provider)");
  }
  return parts.join(" · ") || "Idle";
}

function parseSseBuffer(buffer) {
  const normalized = buffer.replaceAll("\\r\\n", "\\n");
  const events = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    const idx = normalized.indexOf("\\n\\n", cursor);
    if (idx === -1) break;
    const block = normalized.slice(cursor, idx);
    cursor = idx + 2;
    const dataLines = [];
    for (const line of block.split("\\n")) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    try {
      events.push(JSON.parse(dataLines.join("\\n")));
    } catch {
      // Ignore malformed SSE block.
    }
  }
  return { events, rest: normalized.slice(cursor) };
}

function renderUndoButton(canUndo) {
  clearNode(phActions);
  if (!canUndo || !sessionToken) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-secondary";
  btn.textContent = "Undo fresh boundary";
  btn.addEventListener("click", async () => {
    const res = await fetch("/ag-ui/undo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + sessionToken,
      },
      body: JSON.stringify({ threadId }),
    });
    if (res.ok) {
      appendMessage(phLog, "msg-note", "Restored prior thread context.");
      clearNode(phActions);
    }
  });
  phActions.appendChild(btn);
}

function applyEventsToPane(events, metaEl, logEl, isPaceHelm) {
  let state = {};
  let assistantEl = null;
  for (const event of events) {
    if (event.type === "STATE_SNAPSHOT" && event.snapshot) {
      state = { ...event.snapshot };
      metaEl.textContent = formatStateMeta(state);
      if (isPaceHelm) renderUndoButton(Boolean(state.canUndoFresh));
    } else if (event.type === "STATE_DELTA" && Array.isArray(event.delta)) {
      for (const op of event.delta) {
        if (op.op === "replace" && typeof op.path === "string" && op.path.startsWith("/")) {
          state[op.path.slice(1)] = op.value;
        }
      }
      metaEl.textContent = formatStateMeta(state);
      if (isPaceHelm) renderUndoButton(Boolean(state.canUndoFresh));
    } else if (event.type === "TEXT_MESSAGE_START") {
      assistantEl = appendMessage(logEl, "msg-assistant", "");
    } else if (event.type === "TEXT_MESSAGE_CONTENT") {
      if (!assistantEl) assistantEl = appendMessage(logEl, "msg-assistant", "");
      assistantEl.textContent += String(event.delta || "");
    } else if (event.type === "RUN_ERROR") {
      appendMessage(logEl, "msg-note", "Error: " + String(event.message || "unknown"));
    }
  }
}

function playReplayScenario(scenario) {
  clearNode(rawLog);
  clearNode(phLog);
  clearNode(phActions);
  for (const turn of scenario.turns) {
    appendMessage(rawLog, "msg-user", turn.userPrompt.en);
    appendMessage(phLog, "msg-user", turn.userPrompt.en);
    applyEventsToPane(turn.events.en.raw, rawMeta, rawLog, false);
    applyEventsToPane(turn.events.en.pacehelm, phMeta, phLog, false);
  }
}

async function streamLiveLane(endpoint, prompt, metaEl, logEl, isPaceHelm) {
  appendMessage(logEl, "msg-user", prompt);
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: "Bearer " + sessionToken,
    },
    body: JSON.stringify({
      threadId,
      runId: "run-" + (++runCounter),
      messages: [{ role: "user", content: prompt }],
      forwardedProps: {
        providerId: providerSelect.value || undefined,
      },
    }),
  });
  if (!res.ok || !res.body) {
    appendMessage(logEl, "msg-note", "Request failed (" + res.status + ").");
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let state = {};
  let assistantEl = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseSseBuffer(buffer);
    buffer = parsed.rest;
    for (const event of parsed.events) {
      if (event.type === "STATE_SNAPSHOT" && event.snapshot) {
        state = { ...event.snapshot };
        metaEl.textContent = formatStateMeta(state);
        if (isPaceHelm) renderUndoButton(Boolean(state.canUndoFresh));
      } else if (event.type === "STATE_DELTA" && Array.isArray(event.delta)) {
        for (const op of event.delta) {
          if (op.op === "replace" && typeof op.path === "string" && op.path.startsWith("/")) {
            state[op.path.slice(1)] = op.value;
          }
        }
        metaEl.textContent = formatStateMeta(state);
        if (isPaceHelm) renderUndoButton(Boolean(state.canUndoFresh));
      } else if (event.type === "TEXT_MESSAGE_START") {
        assistantEl = appendMessage(logEl, "msg-assistant", "");
      } else if (event.type === "TEXT_MESSAGE_CONTENT") {
        if (!assistantEl) assistantEl = appendMessage(logEl, "msg-assistant", "");
        assistantEl.textContent += String(event.delta || "");
      } else if (event.type === "RUN_ERROR") {
        appendMessage(logEl, "msg-note", "Error: " + String(event.message || "unknown"));
      }
    }
  }
}

function setMode(nextMode) {
  mode = nextMode;
  modeReplayBtn.setAttribute("aria-pressed", String(mode === "replay"));
  modeLiveBtn.setAttribute("aria-pressed", String(mode === "live"));
  clearNode(rawLog);
  clearNode(phLog);
  clearNode(phActions);
  rawMeta.textContent = mode === "replay" ? "Example replay" : "Idle";
  phMeta.textContent = mode === "replay" ? "Example replay" : "Idle";
}

modeReplayBtn.addEventListener("click", () => setMode("replay"));
modeLiveBtn.addEventListener("click", () => setMode("live"));
resetBtn.addEventListener("click", async () => {
  clearNode(rawLog);
  clearNode(phLog);
  clearNode(phActions);
  if (sessionToken) {
    await fetch("/ag-ui/reset", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + sessionToken,
      },
      body: JSON.stringify({ threadId }),
    });
  }
  rawMeta.textContent = "Idle";
  phMeta.textContent = "Idle";
});

promptForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = promptInput.value.trim();
  if (!text) return;
  if (mode !== "live") {
    setMode("live");
  }
  if (!sessionToken) {
    appendMessage(rawLog, "msg-note", "Missing bridge session token. Open /pair from your terminal.");
    return;
  }
  promptInput.value = "";
  await Promise.all([
    streamLiveLane("/ag-ui/raw", text, rawMeta, rawLog, false),
    streamLiveLane("/ag-ui/pacehelm", text, phMeta, phLog, true),
  ]);
});

async function bootstrap() {
  try {
    const res = await fetch("/health");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    scenarios = Array.isArray(data.replayScenarios) ? data.replayScenarios : [];
    clearNode(providerSelect);
    for (const p of data.providers || []) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.label + " (" + p.defaultModel + ")";
      providerSelect.appendChild(opt);
    }
    clearNode(scenarioRow);
    for (const sc of scenarios) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary";
      btn.textContent = sc.title.en;
      btn.addEventListener("click", () => {
        setMode("replay");
        playReplayScenario(sc);
      });
      scenarioRow.appendChild(btn);
    }
    if (scenarios[0]) {
      playReplayScenario(scenarios[0]);
    }
    statusBadge.textContent = (data.providers || []).length > 0
      ? (sessionToken ? "Paired · Ready" : "Read-only (open /pair)")
      : "No local provider detected";
  } catch {
    statusBadge.textContent = "Disconnected";
  }
}

bootstrap();
`;
