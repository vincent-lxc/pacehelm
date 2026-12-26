# Changelog

All notable changes to **PaceHelm** (formerly PaceGate) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Historical entries below `0.3.0` summarize pre-release milestones merged to `main` prior to the first GitHub Release; no release date is claimed until a tag is formally published.

## [Unreleased]

## [0.3.1] — 2026-12-26

### Added
- **Multi-window online quota pacing & critical reserve protection (`#31`)**: Added `RouteQuotaWindowSchema` / `RouteQuotaWindowsSchema` (`MAX_ROUTE_QUOTA_WINDOWS = 8`) with `poolId`, `remainingFraction`, `periodMs`, `resetsAtMs`, and `reserveFraction`, extending `RouteCandidate` with optional `quotaWindows` (retaining `quotaHeadroom` as scalar fallback) and `RouteScoringInput` / `wire.ts` with `nowMs` and `critical` support.
- **Stateless `quota-pacing` extraction & Stage 1 `rankLogicalModels` (`#35`)**: Extracted multi-window online quota pacing and critical-task reserve protection into `packages/shared/quota-pacing.ts` (`evaluateQuotaWindow`, `assessQuotaPacing`), delegated `scoreRouteCandidates` directly to `assessQuotaPacing`, and added channel-free, quota-free Stage 1 `rankLogicalModels` with deterministic `canonicalModelId` deduplication and stripped channel-only telemetry (`infraFailureRate`, `cacheHitRatio`).
- **Host-injectable `SignalProvider` & ReDoS-safe Layer 0 decoupling (`#33`)**: Added `packages/shared/signals.ts` (`SignalProvider`, `TaskSignals`, `PreTurnSignalRequest`, `PostTurnSignalRequest`, and bounded literal-only `StructuredLayer0RuleSetSchema`), added optional `layer0Rules` to `HarnessPolicyBundleSchema`, stripped domain-specific vocabulary from minimal default Layer 0 rules, and added configurable `createPaceHelmCloudWorker({ planLimits })` with non-negative integer guards.
- **Optional `resolvedRoute` passthrough on `spawnEphemeralWorker` (`#36`)**: Added backward-compatible `WorkerResolvedRoute` passthrough on `spawnEphemeralWorker` / `HarnessHostAdapter.spawnIsolatedWorker` (both `onWorkerCreated(workerThreadId, resolvedRoute?)` and return payload `{ workerThreadId, resolvedRoute? }`) plus optional `routeVariant` on `IsolatedTaskCardState`, allowing `registerIsolatedCard` to record the resolved route and effective `lastTurnPolicy` in a single `lifecycle.state` broadcast.
- **Local Node HTTP server embedding example (`#32`)**: Added `examples/host-adapter-http/` (`demo.ts` and `README.md`) showing how to mount built-in lifecycle routes beside a host-owned turn over loopback, covered by `tests/examples/host-adapter-http.test.ts`.
- **Offline Codex usage snapshot converter (`#29`)**: Added `examples/trace-benchmark/converters/codex-jsonl.ts` with synthetic manifest/fixtures and `tests/examples/codex-jsonl-converter.test.ts`, streaming offline Codex JSONL usage counters + explicit experiment annotations to stdout while deduplicating cumulative snapshots, rejecting inconsistent counters/annotations, and omitting raw session IDs, paths, messages, and tool output.

### Changed
- **Default-visible reply execution badge, refined `auto_fresh` gating & bounded history (`#38`)**: Updated `shouldShowExecutionTraceTag` and `ReplyExecutionBadge` to display whenever a non-empty `model` is provided (preserving legacy omitted-`model` behavior and adding optional `onlyWhenManaged: true` opt-in); relaxed `shouldTriggerAutoFresh` to require `recentExchanges.length >= 2` while debouncing `turnsSinceFreshOrCompact < 1` via `awaitingFirstTurnAfterFresh` (or an active non-undone `autoFresh` banner); lowered default `topicShiftMinConfidence` from `0.85` to `0.78`; exported `MAX_AUTO_FRESH_HISTORY = 5` with read-only historical dividers in `AutoFreshActions`; and gated non-`fresh` `LifecycleCompactionExtras` evaluation triggers on bot lifecycle enablement.
- **Top-level `Auto` toggle & per-bot `strategy` menu (`#30`)**: Extended `state-store` and `POST /api/ext/session-lifecycle/toggle` with optional per-bot `strategy` (`balanced` | `quality` | `speed` | `null`), upgraded `HarnessModelMenuRow` with an `Auto` mode header and inline strategy switcher, exported `resolveModelTriggerAutoPrefix`, and maintained 100% Tier-1 locale parity across `en`, `zh-Hans`, and `zh-Hant`.
- **Package metadata, version bump & documentation alignment (`#34`, `#37`, release prep)**: Pointed root `package.json` `homepage` to `https://pacehelm.org/` (`#37`), bumped `@pacehelm/core` and `@pacehelm/cloud` versions from `0.3.0` to `0.3.1`, and aligned `README.md`, `README.zh-CN.md`, and `llms.txt` to the `@pacehelm/core@0.3.1` (`v0.3.1`) release baseline (`#34`, release prep).

### Fixed & Hardened
- **Awaiting external work guard, strict `requireDiff` & cascade baselines (`#30`, `#31`)**: Added `requiresMainThreadContext` on `beforeUserTurn` and `awaitingExternalWork` / `awaitingExternalReason` on `afterTurn` so isolated workers waiting on external async work are not prematurely verified and killed; excluded untouched `existingClaimed` files from `targetFiles` under `requireDiff: true`, verified external absolute paths via mtime/size changes, recorded per-hop cascade baselines (`Hop 0 -> Hop 1`) and synced `taskDifficultyP`, propagated `execution` + `modelSelectionSource` to `appendMainNotice` (`#30`), guarded deleted awaiting workers via `hasWorkerTask`, and marked bots unavailable on hydration failure (`#31`).
- **Read-only `clarifying` lifecycle gating, rollback & skip-execute split (`#33`)**: Restricted automatic `clarifying` entry to `workspace_build` turns (defaulting omitted `executionKind` to `workspace_build` for backward compatibility), rolled back empty-plan failed/stopped/blank `clarifying` turns to `direct` with banner dismissal, and separated synchronous pure-clear `skipClarify(threadId)` from async `skipClarifyAndExecute(botId, threadId)` (with `isThreadBusy` guard, concurrency idempotency, scoped one-shot anti-re-entry token, and untruncated multi-round prompt recovery).
- **`auto_fresh` replay, debounce, attribution & persistence hygiene (`#38`)**: Guarded `undoAutoFresh` replays against re-entry via `skipAutoFreshOnceTokens` and `[Prior context restored by user]` prefix checks; cleared stale `awaitingFirstTurnAfterFresh` state after `warm_compact` and isolated-task turns; resolved historical `autoFreshUndone` by `messageId` in `collectSessionLifecycleContext` and forwarded `messageId` in `AutoFreshActions`; guarded malformed `model: undefined` / empty / `null` inputs in `shouldShowExecutionTraceTag`; and hardened on-disk `autoFreshHistory` migration validation, deduplication, and `MAX_AUTO_FRESH_HISTORY` clamping in `state-store.ts`.

## [0.3.0] — 2026-12-21

First public release of **`vincent-lxc/pacehelm`** (`@pacehelm/core`).

### Added
- **npm packaging pipeline & trace benchmark harness (`#21`)**: Added `dist/` ESM + `.d.ts` + Tier-1 `locales/*.json` build script (`scripts/build-dist.mjs`), external-consumer tarball smoke verification (`scripts/smoke-pack.mjs` covering ESM imports, TypeScript `NodeNext`/`bundler` checks with `skipLibCheck: false`, and tar path/symlink/hardlink guards), and `examples/trace-benchmark/` distinguishing `synthetic` fixtures from real traces with recursive credential scanning.
- **Launch & onboarding assets (`#20`, `#23`)**: Light/dark side-by-side comparison SVGs (`assets/pacehelm-contrast-{light,dark}.svg`), a compact terminal walkthrough GIF generated from `pnpm example`, root `llms.txt` for agent discovery, and this `CHANGELOG.md`.
- **Stateful Cascade escalation (`#16`)**: Redacted, baseline-grounded handoff packet builder (`packages/core/cascade-handoff.ts`), bounded escalation from `fast`/`balanced` L1/L2 quality failures to a fresh `flagship` isolated worker without invalidating main-thread Prompt KV-Caches, and capability-gated cascade telemetry (`cascaded`, `cascadeSucceeded`).
- **Offline quota headroom routing (`#11`)**: `headroom` dynamic selection in `replayQuota` with per-window integer `reserve` protection for `critical` tasks, optional relative cost penalties, and expanded `examples/minimal-agent/replay.ts`.

### Changed
- **Renamed project to PaceHelm & bumped versions to `0.3.0` (`#23`, release prep)**: Renamed repository/package identity from `pacegate` to `vincent-lxc/pacehelm` (`@pacehelm/core` with root `"."` export and `publishConfig.access = "public"`, and private `@pacehelm/cloud`), bumped both package versions from `0.1.0` to `0.3.0`, renamed public `PaceGate*` symbols to `PaceHelm*`, retained backward-compatible `PaceGateStateDO` export aliases and dual `x-pacehelm-{ts,sig,seam}` / `x-pacegate-{ts,sig,seam}` transition headers (mixed pairs rejected fail-closed), added dual-header CORS allowlisting, refreshed `assets/pacehelm-*.{svg,gif}`, and added `.github/workflows/publish-npm.yml` for npm OIDC trusted publishing.
- **npm OIDC workflow hardening (release prep)**: Removed `cache: pnpm` and `registry-url` from `actions/setup-node@v7` with explicit `package-manager-cache: false` (keeping `node-version: 24` for clean OIDC trusted publishing without placeholder `.npmrc` auth masking), required explicit `refType === "tag" && refName === expectedTag` on `push` events, added strict linear SemVer 2.0 validation plus `@pacehelm/core` package name check, and derived allowlisted `--tag` dist-tags automatically for prereleases (passed to both `dry_run` and live `npm publish --provenance`).
- **Batch 2 routing & metric calibration (`#18`, `#19`)**: Calibrated D1–D5 metrics and difficulty/cascade routing; preserved `difficultyProbs` during cascade escalation; gated mixed missing `cost` penalties in `replayQuota`; forwarded `nowMs` in `/v1/harness/capabilities`; and removed legacy transition defaults in favor of fail-closed behavior.

### Fixed & Hardened
- **Pre-`v0.3.0` audit hardening (`#22`)**: Resolved 3 P1, 5 P2, and deployment documentation findings — added optional `durableStateDo` to wire capabilities schema; added per-caller `POST /v1/harness/telemetry` rate limiting, `event.at` window clamping, and server-side `recordedAtMs` DO expiry; added `/api/ext/feature-eval/assignments` to both lifecycle route allowlists (`11 → 12`), gated `?refresh=1` to admins, and added keyed single-flight coalescing in `FeatureEvalClient.getAssignments`; unified worker baseline cleanup; limited `state-store` clarifying exemption to active 24h records with bounded exponential backoff retries; fixed `policy-eval` edge cases, `routing-benchmark` `referenceMaxCost`, and `route-scoring` `infraPriorWeight`; hardened cloud/JSON/internal-URI redaction, dynamic backtick fences, read-only anti-injection notices, Windows `git.exe` lookup with quoted `PATH` stripping, and HMAC/`/v1`/DO configuration docs (`wrangler.example.jsonc` & bilingual READMEs).
- **Batch 1 hardening (`#17`)**: Hardened authentication, Durable Object state backend support, `state-store` atomicity, routing normalization, and verification checks (D6–D13).

## [0.2.0-milestone] — Pre-Release Milestone (Stage 0–2 & Offline Replay)

Merged to `main` prior to GitHub Releases.

### Added
- **Stage 2 managed routing & local usage (`#14`)**: Group-level managed routing inheritance with tri-state per-agent overrides (`true` / `false` / `null`), read-only introspection routes, privacy-safe 5h/24h local usage and 429 cooldown contracts/UI (`local-usage.ts`, `LocalUsageSummaryRow.tsx`), and `GroupManagedRoutingControl.tsx`.
- **Stage 1 read-only retry & execution badge (`#13`)**: Branch-safe alternate-model retry gating (`ReadOnlyRetryAction.tsx`), sanitized reply execution pills (`ReplyExecutionBadge.tsx`), and message-scoped evaluation attribution.
- **Stage 0 routing contracts (`#12`)**: Bayesian prior/window fusion and 3-strategy multi-objective route scoring (`route-scoring.ts`), fail-closed exclusivity-group filtering, and credential-sanitized execution trace schemas (`execution-trace.ts`).
- **Offline quota replay & LLMRouterBench baselines (`#10`)**: `replayQuota` and `benchmarkRouting` (`Gain@R`, `Gain@B`, `Gap@O`, stratified `byDataset`/`byDifficulty`, cost-weighted utility, and Pareto frontier reporting).

### Docs
- Refreshed bilingual `README.md` and `README.zh-CN.md` to cover Stage 0–2 modules and roadmap (`#15`).

## [0.1.0-milestone] — Initial Open-Source Milestone

Merged to `main` prior to GitHub Releases.

### Added
- **Core open-source harness**: Stateful lifecycle state machine (`clarifying`, `isolated`, `verifying`, `awaiting_acceptance`), cache-safe dual-axis compute allocator, L0/L1/L2 verification loop, zero-cloud local mode, optional Cloudflare Worker (`@pacehelm/cloud`), `OptimalThinkingBench` evaluator (`AUC_OAC`, `Score_ut`, `F1_otb`, `gainOverBaseline`), and `examples/minimal-agent/demo.ts`.
- **Hardening & i18n (`#2`–`#7`)**: Brownfield read-only planning, isolated worker interruption and `beforeUserTurn` concurrency hardening, multi-repo verification baselines, restart self-healing, `zh-Hant` Tier-1 locale normalization, dynamic model/vendor/tier inference, and separation of `infraFailed` from `underthinking` in telemetry.
- **CI & Docs (`#1`, `#8`, `#9`)**: Added GitHub Actions `CI / check` workflow, rewrote bilingual READMEs, and documented research citations (`RouteLLM`, `FrugalGPT`, `LLMRouterBench`, `Adaptive LLM Routing under Budget Constraints`, `OptimalThinkingBench`).
