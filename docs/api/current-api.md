# Current FELTUS API inventory

This is a route inventory of `src/server.js` at baseline `484cb4e` plus the current working-tree implementation. It is intended for deployment and maintenance, not as a promise that every response shape is a stable third-party API contract. Application routes return JSON unless they are streaming or serve the HTML app.

## Authentication model

Production browser sessions use the secure `__Host-feltus_session` cookie. `/api/auth/login`, `/api/auth/logout`, `/api/auth/session`, `/api/health`, and `/api/ready` are handled before the authenticated-session gate. Team sign-in is default-off: while `FELTUS_TEAMS_ENABLED` is not `true`, only the configured owner can establish a production session. When explicitly enabled, active workspace members and users with a valid pending invitation may establish a session. Database RLS and workspace/project permissions remain authoritative. The Auth proxy is same-origin under `/auth/v1/*`, and public signup remains disabled in production.

Requests with an unapproved `Origin` are rejected. Mutating operations use JSON request bodies except document upload, which uses multipart form data. Unsupported methods return `405` on routes with explicit method checks; unknown paths return `404`.

## Routes

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `GET` | `/` and `/index.html` | Public | Serve the FELTUS single-page application. |
| `GET` | `/api/health` | Public | Process liveness. |
| `GET` | `/api/ready` | Public | Dependency readiness for required backend services and PDF extraction. |
| `GET` | `/api/auth/session` | Public | Report whether the browser has an authenticated session; refreshes/clears stale sessions as needed. |
| `POST` | `/api/auth/login` | Public, throttled | Authenticate the configured owner, or an invited/workspace user when team access is explicitly enabled, and set the session cookie. |
| `POST` | `/api/auth/logout` | Public | Clear the session cookie and in-process session. |
| `*` | `/auth/v1/*` | Auth proxy | Same-origin Supabase-compatible Auth API proxy; public signup is disabled. |
| `POST` | `/auth/v1/recover` | Public, throttled | Request password recovery. Team access disabled: the submitted address is replaced with the configured owner. Team access enabled: the submitted account email is used. Responses remain generic and the redirect destination is fixed to `FELTUS_PUBLIC_URL`. |
| `GET` | `/auth/v1/verify` | Public | Verify Auth email-action links. Recovery redirects are forwarded only when their destination origin is configured in the allowed-origin list. |
| `PUT` | `/auth/v1/user` | Recovery access token | Set the new password from a recovery flow. The application reads the access token from the URL fragment, removes the fragment from browser history, and keeps the token in memory while the password is changed. |
| `GET`, `POST` | `/api/apps` | Owner | List owned applications or create an application. |
| `GET` | `/api/apps/:id` | Owner | Read one owned application and its persisted setup state. |
| `PATCH` | `/api/apps/:id/setup` | Owner | Save app basics, setup choices, completed steps, and the resume step. Secret-like setup keys are rejected. |
| `GET` | `/api/apps/:id/sdk.js` | Public module; app calls require an active generated-app session | Serve the zero-dependency generated-app SDK for that app. |
| `GET` | `/api/apps/:id/auth/realtime` | Active generated-app user | Subscribe to registered model changes through an app-scoped SSE stream; row visibility is rechecked with the user's access token. |
| `POST` | `/api/apps/:id/auth/functions/:name` | Active generated-app user | Invoke a configured declarative CRUD function through the user's RLS-scoped access token; updates and deletes require explicit equality filters. Arbitrary JavaScript is not executed. |
| `GET`, `POST`, `DELETE` | `/api/apps/:id/webhooks` | Application owner | Read, register, or delete signed database webhooks; endpoints must use public HTTPS, and signing keys are referenced by Project Secret name. |
| `POST` | `/api/apps/:id/webhooks/:id/test` | Application owner | Send a test event to one configured webhook. |
| `GET`, `POST`, `DELETE` | `/api/apps/:id/functions` | Application owner | Read, add, or delete bounded declarative database functions stored in app setup data. |
| `POST` | `/api/apps/:id/functions/:name/invoke` | Application owner | Test a configured declarative CRUD function under the owner's database identity. |
| `GET` | `/api/apps/:id/realtime` | Application owner | Subscribe to registered model changes through an owner-authorized SSE stream. |
| `POST` | `/api/apps/:id/sql` | Application owner | Execute one bounded SQL statement against only this app's registered `fm_*` tables through the SQL RPC. |
| `GET`, `PUT` | `/api/apps/:id/infrastructure` | Application owner | Read or explicitly configure component ownership in `feltus.infrastructure/v1`; managed build/deployment mutations are blocked for customer- or externally managed components. |
| `GET` | `/api/apps/:id/infrastructure-registrations` | Authorized app user | Read this app's registered services and environments, including ownership and the latest endpoint observation. |
| `POST` | `/api/apps/:id/infrastructure-registrations` | Application owner | Save a metadata-only service or environment record. Only explicitly entered public HTTP(S) base addresses receive a bounded, unauthenticated `HEAD` check. |
| `POST` | `/api/apps/:id/infrastructure-registrations/check` | Application owner | Recheck the exact public endpoint for a saved API/runtime record; redirects and non-public destinations are not followed or contacted. |
| `DELETE` | `/api/apps/:id/infrastructure-registrations/:registrationId` | Application owner | Remove only FELTUS's saved record; this does not change or disconnect the external service. |
| `GET`, `POST` | `/api/apps/:id/backups` | App owner | List the app's customer backup history or create a private, versioned backup of supported app data and uploaded files. |
| `GET` | `/api/apps/:id/backups/:backupId` | App owner | Read one app-scoped backup's current status and restore eligibility. |
| `POST` | `/api/apps/:id/backups/:backupId/restore` | App owner | Restore an eligible backup after integrity checks and creation of a safety snapshot. Generated-app sessions are not authorized. |
| `POST` | `/api/apps/:id/archive` | Owner | Archive an owned app without deleting its data. |
| `GET` | `/api/workspaces` | Team feature enabled; authenticated workspace user | List the user's active workspaces, role, and non-authoritative UI capability hints. All workspace/People routes return `404` while the default-off team feature is disabled. |
| `GET` | `/api/workspaces/:id/people` | Authorized workspace member | List workspace membership and, for People managers, pending invitation metadata. Database RLS is authoritative. |
| `POST` | `/api/workspaces/:id/invitations` | Workspace owner or admin | Create an expiring invitation. Returns the one-time plaintext acceptance token because no email provider is configured; only its SHA-256 hash is stored. |
| `POST` | `/api/workspaces/invitations/accept` | Signed-in invited account | Accept one unexpired, unrevoked invitation matching the signed-in account's verified email. |
| `POST` | `/api/workspaces/:id/invitations/:invitationId/revoke` | Workspace owner or admin | Revoke an unused invitation. |
| `PATCH`, `DELETE` | `/api/workspaces/:id/members/:userId` | Workspace owner or admin | Change a non-owner role or remove a non-owner member. Owner changes require the explicit transfer route. |
| `POST` | `/api/workspaces/:id/ownership-transfer` | Workspace owner | Explicitly transfer ownership to an active member and retain the former owner as an admin. |
| `GET` | `/api/documents` | Owner | List authorized project documents and processing metadata. |
| `GET` | `/api/document-chunks` | Owner | Read authorized extracted document chunks. |
| `GET` | `/api/documents/extraction` | Owner | Read extraction status/evidence metadata. |
| `POST` | `/api/documents/upload` | Owner, throttled | Upload and register a project document. |
| `POST` | `/api/documents/process` | Owner, throttled | Process an authorized document and persist extraction results. |
| `GET`, `POST` | `/api/deployment` | Owner | Read or update a project's deployment state/configuration. |

| `GET` | `/api/ai/route` | Owner | Inspect available model/capability routing. |
| `GET` | `/api/ai/models` and `/api/ai/models/:id` | Owner | List runtime-discovered model metadata or one model. |
| `GET` | `/api/ai/runtime/health` | Owner | Report provider-neutral runtime health, model count, and latency without credentials. |
| `POST` | `/api/ai/embeddings` | Owner | Generate bounded project-authorized embeddings. |
| `GET`, `POST` | `/api/ai/conversations` | Owner | List/search project conversations or create a new conversation with initial controls. |
| `GET`, `PATCH`, `DELETE` | `/api/ai/conversations/:id` | Owner | Read, export, edit controls/archive, or soft-delete an authorized conversation. |
| `GET`, `POST` | `/api/ai/conversation` | Owner | Retrieve or create the authenticated owner's project conversation. |
| `GET`, `DELETE` | `/api/ai/messages` | Owner | Read or clear messages for an authorized project conversation. |
| `GET` | `/api/ai/status` | Owner | Report AI endpoint/model availability. |
| `GET`, `POST` | `/api/jobs` | Owner | List or enqueue a bounded durable project job. |
| `GET`, `DELETE` | `/api/jobs/:id` | Owner | Read job status or request cancellation. |
| `GET` | `/api/tools` | Owner | List built-in, allowlisted tools. |
| `POST` | `/api/tools/execute` | Owner | Execute an audited, project-scoped safe tool. |
| `GET`, `POST`, `DELETE` | `/api/secrets` | Owner | List encrypted-secret metadata, write a secret, or delete it; plaintext is never returned. |
| `GET`, `POST` | `/api/knowledge-bases` | Owner | List or create a project knowledge base. |
| `GET` | `/api/usage` | Owner | Read project AI usage records. |
| `GET`, `POST` | `/api/deployments/history` | Owner | Read or record Coolify-oriented deployment history. |
| `GET` | `/api/system-health` | Owner | Read application dependency and system status. |
| `GET` | `/api/activity` | Owner | Read project activity events. |
| `POST` | `/api/ai/chat` | Owner, throttled | Send a non-streaming project-grounded AI request. |
| `POST` | `/api/ai/chat/stream` | Owner, throttled | Send a project-grounded AI request as a token stream. |
| `GET` | `/api/code/ui` and `/code-assets/*` | Authenticated FELTUS session | Serve the FELTUS CODE workspace frame and its fixed same-origin JavaScript/CSS assets. |
| `GET`, `POST` | `/api/code/workspace` | Authenticated project member; write permission for initialization | Read workspace state or create a private Git workspace for the selected FELTUS project. In local development only, `action=seed_local` accepts one folder name under the configured approved source root and copies safe regular project files into that private workspace. |
| `GET`, `POST` | `/api/code/session` | Authenticated project member; write permission to create | Read or create the project's active FELTUS CODE session. |
| `GET` | `/api/code/tree`, `/api/code/file`, `/api/code/search`, `/api/code/repo-map` | Authenticated project member | Read a bounded repository tree, file, search result, or repo map. Secret paths are excluded or redacted. |
| `PUT`, `POST`, `DELETE` | `/api/code/file`, `/api/code/file/create`, `/api/code/directory`, `/api/code/rename` | Authenticated project member with write permission | Operate on relative paths inside the selected project's workspace; writes require an expected SHA-256 and deletion requires explicit confirmation. |
| `GET`, `POST` | `/api/code/git/status`, `/api/code/git/diff`, `/api/code/git/log`, `/api/code/git/stage`, `/api/code/git/checkpoint` | Authenticated project member; write permission for stage/checkpoint | Read Git state, explicitly stage selected paths, or commit staged changes after confirmation. Git requires a direct `.git` entry and exact `rev-parse --show-toplevel` match; FELTUS CODE never pushes or merges. |
| `GET`, `POST` | `/api/code/tasks`, `/api/code/task` | Authenticated project member; write permission to run | List/run server-side allowlisted validation tasks; arbitrary shell commands are rejected. |
| `POST` | `/api/code/ai/plan`, `/api/code/ai/plan/stream` | Authenticated project member with write permission | Generate a plan through the configured FELTUS AI Gateway; the stream route returns newline-delimited JSON and cancels inference on disconnect. |
| `POST` | `/api/code/ai/edit`, `/api/code/ai/apply`, `/api/code/ai/agent` | Authenticated project member with write permission | Propose selected-file edits, apply only accepted edits with unchanged source hashes, or run a confirmed allowlisted agent task. Project source is blocked unless endpoint policy permits it. |
| `GET` | `/api/model-columns` | Owner | Read columns for an authorized model/table. |
| `GET`, `POST` | `/api/relationships` | Owner | Read or create project model relationships. |
| `GET` | `/api/relationships/deletion-impact` | Owner | Inspect one app-scoped relationship and verify its exact database constraint before removal. |
| `POST` | `/api/relationships/delete` | Owner | Remove one confirmed relationship, then verify registry and canonical state reconstruction. |
| `GET`, `POST`, `PATCH`, `DELETE` | `/api/models` | Owner | Read/create models, update custom fields, or remove one confirmed custom field after dependency and state checks. |
| `GET` | `/api/models/field-impact` | Owner | Inspect stored values and relationship dependencies before removing a custom field. |
| `POST` | `/api/models/rls` | Owner | Update row-level security settings for an authorized model. |
| `GET`, `POST`, `PATCH`, `DELETE` | `/api/models/:id/rows` | Application owner | Browse or change rows in a registered physical model table with app scoping and explicit filters for mutations. |
| `GET`, `POST` | `/api/assets` | Owner | Read or create project assets. |

My Services and My Environment records are stored app-scoped in application setup data and are also returned by `feltus.infrastructure/v1`. Database, sign-in, and storage entries are metadata only; no external credentials or provider mutations are supported. Endpoint statuses mean `Not checked`, `Reachable`, `Needs attention`, or `Unavailable` and reflect the saved observation, not an integration or deployment claim.

The project code is the source of truth for request/response fields. There is no generated OpenAPI document in this revision. Use `npm run check` and `npm run regression` after route changes.

## Error and operational behavior

Protected routes return `401` without a valid FELTUS session. Invalid or unauthorized workspace/project references are rejected by server-side permission checks and database row-level security. Rate-limited operations return `429` with retry timing. Responses carry `X-Request-ID`; use it to correlate supported activity/error telemetry. `/api/health` can remain healthy while `/api/ready` reports unavailable dependencies.

## AI data boundary

The server persists user and assistant messages under the project conversation. `FELTUS_AI_PROVIDER` selects `ollama`, `openai_compatible`, `vllm`, or `llama_cpp`; endpoint credentials remain server-side. `FELTUS_AI_ENDPOINT_TRUST` selects `local_private`, `private_managed`, `external_trusted`, or `external_unverified`; the server validates private resolutions and requires exact host allowlists for private non-loopback and trusted external endpoints. AI redirects are not followed. The current prompt is sent to the configured endpoint. Project context is sent only when `FELTUS_AI_SEND_PROJECT_CONTEXT=true`. History stays disabled unless `FELTUS_AI_SEND_HISTORY=true`, the trust class permits it, and the server reauthorizes the active conversation against the authenticated owner and project. `external_unverified` never receives stored prior turns. History is limited to the recent configured window, maximum 20; browser-supplied history is never authoritative.
