# FELTUS CODE Remediation Ledger

Concise recovery record. Update this file instead of repeating investigations.

## Active execution route
`POST /api/code/ai/studio-agent` and `POST /api/code/ai/resume` (`src/server.js`, shared AI route block)
→ `runCodexAgentLoop` (`src/feltus-code/server/studio-workflow.mjs`)
→ `createWorkspaceTools` (`agent.mjs`) over `file-tools.mjs` + `security.mjs`
→ AI: `createFeltusCodeAIGateway` (`ai-gateway.mjs`) → `createAIProvider` (`src/lib/feltus-ai-providers.js`): `FeltusAI` (Ollama `/api/generate`, `num_ctx`=`FELTUS_AI_CONTEXT_TOKENS`) or OpenAI-compatible (`/v1/chat/completions`). No paid fallback.
→ Validation: `routes.mjs#runAgentCommand` → `task-runner.mjs` isolated snapshot (optional Docker sandbox).
→ Apply/Undo: `change-set.mjs` (`.feltus-code-backups`, `undo_token`), serialized by `withProjectMutationLock`.
→ Durable state: `execution-store.mjs` → `.feltus-code-backups/executions/<id>.json` (0600, git-excluded, invisible to tools).
→ Threads/activity: `feltus_code_actions` (`details.thread_id`) in the single ACTIVE `feltus_code_sessions` row.

## Verified baseline (before this remediation)
- No `docs/FELTUS-CODE-REMEDIATION.md`, no `review.diff`, no supplied partial-fix files in repo; prior "12 isolated tests" not present.
- Hardcoded 15-turn cap; per-turn `maxTokens` 6000 vs `num_ctx` 8192 (≈2k input left); no time/tool budgets.
- `done_reason`/`finish_reason` dropped (truncation undetected); stream end without `done` reported as success.
- `skipped` validation counted as passed; validation not bound to revision or task.
- Turn state in memory only: cancel/disconnect/provider error discarded staged work; no resume.
- `read_file` returns LF lines → multi-line edits never matched CRLF files.
- No-op writes staged; deletes bypassed staged-file limit; no aggregate byte limit; random change-set ids per call.
- Change request could "complete" with zero changes and zero evidence.
- Agent validation ran project npm scripts as host processes (env stripped, FS/network open).
- Retention: none for executions (new).

## Backend contracts
- `POST /api/code/ai/studio-agent` body: `prompt, approval_mode (suggest|auto_edit|full_auto), thread_id?, model?, task?, auto_apply?, paths, open_paths, context_refs`. `Accept: text/event-stream` → SSE; else JSON `{ok, result, thread_id, model, request_id}`.
- `POST /api/code/ai/resume` `{app_id, execution_id}` → same response shapes; 409 `EXECUTION_IN_PROGRESS`; 200 `EXECUTION_ALREADY_FINISHED` with stored result.
- `POST /api/code/ai/cancel` `{app_id, execution_id}` → 202 `cancelling` (live) or 200 `cancelled`.
- `GET /api/code/ai/execution?app_id&execution_id`, `GET /api/code/ai/executions?app_id&thread_id` → `{execution}` / `{executions}`: `status, stage, resumable, staged_paths, revision, result, applied, error`.
- `POST /api/code/change-set/apply`: idempotent (`findAppliedChangeSet`), mutation-locked; `change_set.execution_id` → partial subset validated (409 `PARTIAL_APPROVAL_VALIDATION_FAILED`) and execution ledger updated.
- `POST /api/code/change-set/reject`: optional `execution_id, operation_ids` (partial reject).
- `POST /api/code/change-set/undo`: mutation-locked; `UNDO_CONFLICT` if files changed.

## Execution statuses / events
Statuses: `running, completed, awaiting_approval, blocked, interrupted, cancelled, failed` (+ `resumable`).
Blocker codes: `BUDGET_TURNS_EXHAUSTED, BUDGET_TIME_EXHAUSTED, BUDGET_TOOL_CALLS_EXHAUSTED, NO_PROGRESS, MODEL_PROTOCOL_ERROR, MODEL_OUTPUT_TRUNCATED, PROVIDER_ERROR, PROVIDER_TIMEOUT, STRUCTURAL_VALIDATION_FAILED, VALIDATION_FAILED, VALIDATION_UNAVAILABLE, VALIDATION_UNAUTHORIZED, ENVIRONMENT_BLOCKER, NO_IMPLEMENTATION_EVIDENCE, WORKSPACE_CONFLICT, CANCELLED, INTERRUPTED`.
SSE events: `thread.started, agent.thinking, tool.call, tool.result, file.diff, execution.checkpoint, turn.completed (carries status), turn.error`. All carry `execution_id`.

## Completed corrections
- Controller: env-configurable bounded budgets (`FELTUS_CODE_AGENT_MAX_TURNS|MAX_TOTAL_TURNS|MAX_TOOL_CALLS|MAX_SECONDS|TURN_SECONDS|OUTPUT_TOKENS`), model-aware context/output split, reserve turns, duplicate-call + no-progress detection (revision-aware), implementation-evidence rule with verified no-op (`no_changes_needed` after investigation), structural verification on every path, explicit statuses/blockers, per-turn checkpoints, cancel vs disconnect.
- Validation ledger by execution/revision/task/status; skipped/unavailable/interrupted ≠ passed; 2 repairs per cycle, 6 overall; environment vs implementation classification; Auto Edit runs authorized isolated validation; Full Auto requires pass for the exact revision.
- Workspace: CRLF/BOM-preserving edits, no-op detection, file + aggregate byte limits incl. deletes, stable op/change-set ids, revision hash, unsafe-regex rejection + search time bound, bare task names, snapshot/restore with original-hash conflict detection.
- Gateway: finish reason + truncation, model context capability (Ollama `/api/show`), interrupted streams throw `PROVIDER_STREAM_INTERRUPTED`, accurate usage, per-turn timeout; JSON compaction never cuts mid-object.
- Durable checkpoints, leases (stale-lease recovery), idempotent resume/apply, project mutation lock, bounded retention.
- Validation sandbox: `FELTUS_CODE_AGENT_VALIDATION_SANDBOX=auto|docker|process` (production: Docker required; `process` refused).

## Security constraints (unchanged or strengthened)
Auth + `codePermissionForRequest` unchanged; executions bound to app + actor; tools cannot see `.feltus-code-backups`; protected contracts and deletions always pause; no arbitrary shell; rate limit unchanged.

## Tests (final run, all exit 0)
| Suite | Result |
|---|---|
| `npm run check` | 96 PASS |
| `npm run test:code` | 7 PASS |
| `npm run test:build-studio` | 32 PASS |
| `npm run test:code-agent` (new, deterministic, real modules) | 28/28 |
| `npm run test:code-acceptance` (new, real server + fixture provider + Chromium) | 48/48 |
| `npm run test:code-ui` (real Chromium, 1440x900 + 960x800) | 139 ok |
| `npm run test:wizard` | PASS |
| `npm run regression` | 37 PASS, readiness PASS |
| design-studio / productionization / release-readiness / workspace-seed | 17 / 52 / 22 / 8 PASS |
| `git diff --check` | clean |
| Real Ollama (`qwen2.5-coder:7b`, Full Auto) | 3 files, 4 turns, 80 s, validated, applied, preview running, browser click OK |

Test-assertion changes are limited to policy the specification changed (turn budget default, Auto Edit isolated validation, no-evidence completion, recoverable protocol failure, resume-aware route regexes).

## Defects found during verification (fixed)
- Resumable executions past retention age were never pruned (staged source kept indefinitely).
- Long model calls could outlive the 120 s lease → duplicate resume possible; added lease heartbeat + serialized store writes.
- Resume button rendered permanently disabled (drawn while the failed request was still in flight).
- Stop reason overwritten by later structural-verification result.

## Outstanding / blockers
- Cross-tenant (different user) access verified only at unit level: local dev mode has a single identity.
- Production validation sandbox requires Docker access for the app container (not present in `compose.production.yaml`); without it Full Auto reports `VALIDATION_UNAVAILABLE` (never runs unsandboxed).
- Validation snapshots exclude `node_modules` (pre-existing); npm tasks needing dependencies report `ENVIRONMENT_BLOCKER`.
- Acceptance/real-model runs created 7 disposable local apps (local Supabase only); remove via the app lifecycle UI if unwanted.

## Deployment requirements (not deployed)
1. `FELTUS_AI_SEND_PROJECT_CONTEXT=true` (compose default `false` blocks CODE AI by policy).
2. Forward new variables in `compose.production.yaml` `app.environment` as needed: `FELTUS_AI_CONTEXT_TOKENS`, `FELTUS_CODE_AGENT_MAX_TURNS|MAX_TOTAL_TURNS|MAX_TOOL_CALLS|MAX_SECONDS|TURN_SECONDS|OUTPUT_TOKENS`, `FELTUS_CODE_EXECUTION_LEASE_SECONDS`, `FELTUS_CODE_AGENT_VALIDATION_SANDBOX` (defaults are safe if omitted).
3. Validation sandbox: keep `auto` (production ⇒ Docker required). Grant Docker only via a dedicated, restricted runner/socket proxy; do not mount the raw socket into the app container without review.
4. Persistent volume for `FELTUS_CODE_WORKSPACE_ROOT` (`/data/feltus-code`, already present) holds checkpoints + backups.
5. Reverse proxy: SSE pings every 5 s; ensure read timeout ≥ 60 s and buffering off for `/api/code/ai/*` (headers already sent).
6. Single app instance assumed for in-process Cancel; durable leases cover restart.

## Local drive access (added)
- Native, local development only: `FELTUS_CODE_LOCAL_ROOTS` (absolute folders, ";"-separated) lists approved roots; refused at startup in production. `local-folders.mjs` resolves folders canonically (no symlinks/junctions), inside an approved root, never FELTUS storage/workspaces/source (or a parent of them), never dependency/VCS folders; one project per folder; links persisted in `<CODE_WORKSPACE_ROOT>/.local-links.json` and re-validated on every request (`assertCodeRepositoryRoot`). `codeRepositoryRoot` returns the linked folder, so the agent, change sets, backups (`.feltus-code-backups` inside the folder), undo, locks, validation snapshots and Preview (snapshot copy; `linkedRoot` in the Docker runner, never a direct mount) all work in place. Owner-only link/unlink.
  API: `GET /api/code/local-folder`, `GET /api/code/local-folder/browse?path=`, `POST /api/code/local-folder {action: link|unlink, path}`.
- Browser bridge, any deployment (Chrome/Edge File System Access): the UI connects a folder handle (IndexedDB), uploads local edits before each agent run, and writes applied changes back after agent apply, manual apply, Undo and Save. Last-sync SHA-256 manifest: uploads never overwrite unsynced FELTUS changes; write-back never overwrites local edits; secret-bearing files never leave the computer and redacted content is never written back. `local-sync.mjs`; API `GET /api/code/local-sync/status`, `POST /api/code/local-sync/import` (mutation-locked), `POST /api/code/local-sync/diff` (paginated).
- Tests: 5 deterministic tests in `test:code-agent`; acceptance flows 13 (native, real server) and 14 (bridge, real Chromium with an origin-private-file-system handle standing in for the OS picker).

## Add a project (added)
- Root cause of the reported GitHub error: `POST /api/apps` with `creation_path: existing_application` returned 503 `GITHUB_INTEGRATION_UNAVAILABLE` whenever the GitHub OAuth app (`FELTUS_GITHUB_CLIENT_ID`, `FELTUS_GITHUB_CLIENT_SECRET`, `FELTUS_SECRET_ENCRYPTION_KEY`, `FELTUS_PUBLIC_URL`) was not configured, and the import page offered no other source. The gate now applies only to `import_source: github_account`; `repository_url` and `local_folder` work without it. `setup_data.import_source` records the choice.
- Home, Projects and the CODE header link to `/apps/import` ("Add a project"): GitHub repository (address + optional branch), Folder on this computer (opens CODE with the folder panel: in-place link when `FELTUS_CODE_LOCAL_ROOTS` is set, browser folder picker otherwise), or GitHub account (existing OAuth flow, shown as unavailable when not configured). A failed import keeps and reuses the created project on retry.
- `POST /api/code/workspace {action: import_git, repository_url | local_path, branch?}` (owner only): `git-import.mjs` parses https addresses on allowed hosts (`FELTUS_CODE_GIT_IMPORT_HOSTS`, default github.com), refuses credentials in URLs, ssh/http/file, queries and odd paths; clones shallow, single-branch, no tags, no submodules, hooks disabled, symlinks as files, https-only protocol, 180 s timeout, minimal environment. Hosted FELTUS disables credential helpers and global/system Git config; local development may use the saved Git sign-in (non-interactive). `local_path` must be a Git repository inside an approved local root. `populateWorkspaceFromDirectory` (local-source-seeder.mjs) copies with the seeding exclusions and limits into a fresh baseline commit and never replaces a workspace that has files or commits (`WORKSPACE_NOT_EMPTY`).
- Known limits: the seeding exclusions also skip folders named `build`, `dist`, `vendor`, `tmp`, `logs` in imported repositories; private repositories on hosted FELTUS need the GitHub account connection or the folder option; disk use during a clone is bounded only by the timeout.
- Tests: 4 unit tests in `test:code-agent`; wizard creation rules in `test:wizard`; acceptance flow 15 (API import from a local Git repository, and the home-screen flow in Chromium). `scripts/production-smoke.mjs` now pins `FELTUS_CODE_LOCAL_ROOTS` empty so a developer .env cannot break the production simulation.

## Next action if interrupted
None required for this phase. Optional: Docker runner service for production validation; remove disposable local apps.
