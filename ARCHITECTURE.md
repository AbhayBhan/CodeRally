    # Code Rally · First-release architecture

[README](README.md) · Architecture · [Phase 2: project workspaces](#phase-2--project-workspaces)

Use **React and TypeScript** in the browser, **Node.js and TypeScript** on Azure, and **MongoDB** for durable project data. Run one shared application and a separate, private frontend compiler. Each active project needs files and a build, without a dedicated virtual machine.

## Where React runs

There are two React applications. Code Rally’s editor is trusted application code. The site being edited contains code written by members and AI. Azure serves the editor and compiles the project. Each browser renders the resulting site inside an isolated preview. Everyone gets the same build ID and can interact with it independently.

```mermaid
flowchart LR
    User["React workspace<br/>Monaco editor"] <-->|HTTPS and WebSocket| App["Azure Container Apps<br/>Node.js + TypeScript"]
    App <-->|Projects and history| DB["MongoDB Atlas on Azure"]
    App -->|Managed identity| Vault["Azure Key Vault"]
    App <-->|Model requests and streams| AI["Amazon Bedrock"]
    App <-->|Source snapshot and bundle| Build["Private Container App<br/>esbuild"]
    User -->|Authorized build| Frame["Sandboxed preview<br/>in each browser"]
    Shell["Azure Static Web Apps"] -->|Fixed preview shell| Frame
```

## Service boundaries

| Component | First-release choice | Responsibility |
| --- | --- | --- |
| Workspace | React, TypeScript, Vite, Monaco and Yjs | Render the dashboard, shared editor, chat, file comparisons, presence and preview controls. Ship the compiled UI with the API on one origin. |
| Application | Node.js, TypeScript and Fastify on [Azure Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/ingress-overview) | Serve the UI, handle HTTP requests, maintain WebSocket connections and coordinate edits, AI work and builds. Keep these as modules in one service. |
| Identity | Code Rally accounts | Email and password sign-up and log-in, scrypt password hashes, companies with owner, admin, member and viewer roles, and one-time invite links. No external identity provider. |
| Data | Official MongoDB Node.js driver and [MongoDB Atlas on Azure](https://www.mongodb.com/docs/atlas/reference/microsoft-azure/) | Persist accounts, projects, memberships, documents, conversations, changes and usage. Connect through a configurable MongoDB URI. |
| AI | [Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/what-is-bedrock.html) | Route explanations, planning, code changes and debugging through the approved models. |
| Secrets | [Azure Key Vault with managed identity](https://learn.microsoft.com/azure/container-apps/manage-secrets) | Provide the application with its model key, database URI and authentication secrets. |
| Build and preview | Internal Container App with esbuild and a separate [Azure Static Web Apps](https://learn.microsoft.com/en-us/azure/static-web-apps/configuration) origin | Compile a bounded snapshot. Host a fixed preview shell without placing private projects on a public site. |
| Operations | [Azure Monitor and Application Insights](https://learn.microsoft.com/en-us/azure/azure-monitor/app/opentelemetry-enable) | Measure failures, reconnects, build times and AI usage without collecting user source, prompts or credentials in telemetry. |

## A project from sign-in to preview

### 1. Sign in and join

Code Rally keeps its own accounts. The first person signs up with a company name, their name, an email and a password, and becomes the company's owner. Passwords are stored as scrypt hashes with a random salt (N = 2^15). Log-in compares in constant time, does the same work for unknown addresses, and locks an address for 15 minutes after ten failures; per-client rate limits apply too. Each account belongs to one company with a role: owner, admin, member or viewer. Owners and admins create one-time invite links for an email address and role. Only the link's hash is stored, and it expires in seven days. Accepting creates the account for that address. Every company member can open every company project: owners and admins as project owners, members as editors, viewers as viewers, unless their explicit project role is higher. Role changes and removals update every company project, and a removal ends the person's sessions. The backend sets a secure, HTTP-only session cookie on sign-up and log-in. Verify session, origin and project permissions on HTTP requests and WebSocket connections. Recheck the role on every privileged action.

An owner creates an expiring, single-use link for an editor or viewer. Store only its hash, target project, intended role and expiry. Require sign-in before redeeming it. Role changes and removals take effect on open connections and pending writes. A viewer may interact with the preview but cannot change source or invoke AI.

### 2. Edit together

Use [Yjs with Monaco](https://docs.yjs.dev/ecosystem/editor-bindings/monaco) for simultaneous text edits. Give each file a stable ID so a rename preserves its history. The application validates file operations and coordinates one live room per project. Presence, cursors and follow mode are temporary. Source changes and submitted conversations are durable.

- Save [incremental updates](https://docs.yjs.dev/api/document-updates) in MongoDB before acknowledging them as saved. Periodically create snapshots to keep recovery fast.
- On reconnect, recheck access, exchange missing updates and reconcile unsaved local changes. Show a recovery copy if an edit can no longer be applied.
- Start with [one warm application replica](https://learn.microsoft.com/en-us/azure/container-apps/scale-app) to keep room coordination simple. A restart can briefly interrupt collaboration. Use a MongoDB lease and revision checks to prevent overlapping deployments from accepting competing writes. Rebuild rooms from persisted state.

### 3. Build a shared preview

1. After a short pause in editing, capture the saved project revision. Coalesce rapid edits and discard results for superseded revisions.
2. The application sends a file snapshot to the internal compiler. Use [esbuild’s virtual file hooks](https://esbuild.github.io/plugins/) with React, TypeScript, JavaScript, CSS, local assets and a published list of pinned packages. Show unsupported imports as actionable diagnostics.
3. The compiler has no model key, database credentials or application identity. Limit file sizes, build time, memory and concurrent jobs. Never execute project scripts, arbitrary package installs, user build plugins or server-side project code.
4. The application saves the most recent successful bundle in [MongoDB GridFS](https://www.mongodb.com/docs/drivers/node/current/crud/gridfs/) under its project and revision, then announces the build ID. Authorized members fetch it through the API. Keep the working version on screen when compilation fails. Retire superseded bundles after active clients switch. Show browser runtime errors separately.
5. A fixed shell on a separate origin receives the authorized bundle through a validated [message channel](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage). Execute it only inside a nested [sandboxed frame](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox) with scripts allowed and an opaque origin. Restrict network access, popups and navigation. Accept only bounded diagnostics from the frame. No session tokens, secrets or privileged commands cross into project code.

Opening the preview in a new tab uses an authenticated Code Rally page containing the same sandbox. Each refresh can reset in-memory demo data. The initial template should make this clear. This approach supports interactive frontend sites within the published dependency list and avoids running arbitrary user servers.

### 4. Ask AI to change the project

All accounts share Code Rally’s Amazon Bedrock key and usage controls. When a user joins a project the server sends the available models, with the default first, and where the user stands against today's limits. It sends those again after each model call in the project. Owners and editors can choose a model per message. The browser remembers the choice per account. The server checks the selection before reserving usage and records the model with the message. The key stays on the server.

1. Capture the requester, mode, model, editable file IDs and source snapshot in the project queue. Run the agent outside the queue. Room jobs hold the cancellation controller and public activity. A restart ends active work, while completed posts and plans survive.
2. Build context like a working conversation, sized to the model's context window, as Claude Code, Replit Agent and Bolt do. Each request carries, in this order: earlier turns as digests, then the conversation in this thread oldest first, then the current project files (lockfiles excluded, at most half the request, named files first when a project is too large), approved project guidance, recent project changes, and finally the current request and attachments. Each turn holds its request, its reply, a `work` summary of what it changed, and `steps`: that task's working log. The stored log records each step's note, the tools it called, what they returned (each cut to 6,000 characters) and its checks, under 150,000 characters per task. Later requests get only the notes, tool names, the end of command output and the checks. File text from past tasks is left out: a long conversation once carried seven outdated copies of the same file. Failed and rejected turns keep their outcome but not their reply. The conversation only grows at its end, so it leads the request and stays a prefix that providers can cache between tasks. Logs never go to browsers. When a request would exceed the window, the oldest turns lose their working logs first, then drop out whole; there is no automatic summarizing yet. Within a task the steps form one conversation (`turns` in `backend/src/agent/orchestrator.ts`). The first message carries everything above. Each later message carries only what the last step's tools returned, the staged paths, failed checks and any correction, so the model builds on its own steps. Each step is replayed as a function call with the private reasoning the model returned (Claude refuses reasoning written under different instructions or an edited conversation, so that is left out after such a change), and the next message is that call's output. One step's results may use a quarter of the window. When a task's own steps pass 120,000 tokens, or no longer fit the model's window, it opens a new conversation from its notes and current draft. A whole-file read of an unchanged file already in `projectFiles` returns a short note; a line range, or a file this task changed, returns its current text. Each past turn also carries `work`: the files that task changed, with their added and removed lines, plus the commands it ran and its last check result, capped at about 1,600 characters. That way Rally remembers what it did, not just what was asked. A finish with edits states what changed and any requested part it did not do. Each post records the largest request's input tokens, the model window, cached tokens and how those tokens split across instructions, project files, conversation, the task's own work and other. The meter shows that split, and next to it the tokens spent in the chat, which grow much faster than the window because every step sends the context again.
3. Every step uses one validated schema, whichever model runs it. `backend/src/agent/bedrock.ts` sends it to Amazon Bedrock as Chat Completions. A step, a chat reply included, is a call to one tool that the model is made to use, because Bedrock does not hold the open models to a JSON format. Plan exposes read-only tools. Edit also supports nested creation, unique text replacement, whole-file writes, deletion, diff and private compilation. The backend executes each batch and returns bounded results. List, search and read operate over the entire project snapshot. Edit permissions apply only to mutations of existing files. Clarifications are buffered so a request for the user to read project files can be retried as a bounded read batch. A question pauses work through a durable waiting post. Answering starts a linked turn. The team sees public activity and streamed answers.
4. Keep drafts in memory. Validate paths, selection, identity and limits including implicit folders. Compile the full candidate using the internal service, discard artifacts and return bounded project diagnostics. Ask for repairs within budget. A successful final bundle produces a fingerprint and a single base-to-draft diff.
5. For both approval modes, reconcile against live sources under the room queue. Hold conflicts for review. If the candidate fingerprint changed, release the queue, compile again and recheck the proposal, permissions and merged result. Commit only a validated candidate through the normal Yjs and history transaction. Shared preview publication runs separately. Undo uses the existing inverse merge.

Edit keeps all its tools until the last step, which must end the task. Steps that only re-read known files, or repeat earlier ones, get a short instruction in the next message. A second repeat stops the task.

**Going in circles.** After each failed check, Rally compares its errors with the last ones, by file and error code. If an error survived a fix, or three steps in a row left a failing draft unchanged, it asks the helper model (`gpt-oss-20b`) for a second opinion. The helper sees only the error, the files involved, the paths, what was tried and which errors came before, not the long conversation that keeps leading to the same idea. The next message says that the approach is not working and carries the opinion, unless it would change text that is not in the file. Seven steps without a change stop the task and keep the draft. Imports that lead nowhere need no model: `importHint` adds the right path to the diagnostic. In December 2026 a 3D game that one wrong import had kept failing for 17 steps was replayed. The old code finished 2 of 5 runs, in 10 and 15 steps. With the hint, all 6 runs across three models fixed the import: five at the first attempt, and one after a second opinion because the model misread the hint.

**Small decisions.** `backend/src/agent/helper.ts` holds each question for the helper model with its instructions and answer format, and `backend/src/services/helper.ts` asks it. Each answer takes about a second and has a fallback, so nothing fails without it. Measure a new question on real cases before relying on it.

When the model calls a task done and its draft passes the checks, Rally remembers that version. If later work, such as an item the review found missing, ends without passing, that version is offered as a partial draft. A model that sends nothing for 90 seconds is asked again.

Large app requests on a fully editable, unchanged starter can use one planning step and five groups of files within the task budget. The planner defines the shared interfaces and component responsibilities. Each group has a strict response schema with one required source string per assigned file. Translate each validated group into ordinary draft tools and advance only on success. The last group triggers compilation. Use any remaining steps for repairs. On an explicit output limit, discard the incomplete response and ask for a smaller batch, up to twice in a row. A step that fits resets the count. A reply that is cut off, malformed or not a valid step (`BadReply`) runs nothing and is asked for again, up to twice in a row. After that the draft is checked and offered, or kept for Continue.

Retry follow-ups can include up to three consecutive failures by the same author in this thread. For a bare retry of a failed edit, recover the task and up to two related user reports from earlier attempts on the same files. Read the current snapshot with current permissions. Never replay discarded changes. A retry of an edit can finish with changes or ask for missing information. A finish that changed no file, including one that rewrites a file with identical text, gets one correction and then ends as failed with "No files changed". A question after edits preserves a compilable draft for manual review.

Each model has a first-in, first-out queue in the active backend process. Hold one slot through the entire response stream and space requests by `AI_REQUEST_GAP_MS`. Share rate-limit cooldowns across chats on the model. Retries join the back of the queue and reuse the original token reservation. Local tools and other models can continue.

If a budget limit stops work, compile the last intact draft when possible. Only an explicit finish can auto-apply. A compiled partial draft requires an editor to approve it through the same reconciliation and validation path. Cancellation and access loss stop the task without recovery.

**Free to users still creates Bedrock charges.** Enforce per-account request and token allowances, cap concurrent work, bound input and output size, and reserve the company's allowance for a limited model and the global daily allowance before each model call. Warn people in the composer from 80% of a limit. Reconcile actual usage afterward. Provide an operator pause switch and alert on unusual consumption. If a limit or [Bedrock quota](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas.html) is reached, explain when to retry. Keep editing and preview available.

## Deployment and release checks

- Provision Azure resources with [Bicep](https://learn.microsoft.com/en-us/azure/azure-resource-manager/bicep/overview). Use separate development and production settings. Only the application receives Key Vault access. Keep credentials out of source control, browser bundles and build logs.
- Use an Azure-hosted MongoDB deployment near the application. Atlas is managed by MongoDB and has [separate account and billing setup](https://www.mongodb.com/docs/atlas/billing/azure-self-serve-marketplace/). Verify network access, backups and restore with the selected deployment. Use the supplied MongoDB URI if an Azure-hosted cluster is already available.
- Validate the Azure region, Bedrock model access and quota, and cost before provisioning. Measure warm and idle costs for the application and compiler. Set usage allowances from a small real workload.
- Run the [release walkthrough](README.md#release-walkthrough) on Azure. Include a service restart during edits, a stale AI proposal, a revoked session, a failed build and an exhausted AI allowance. Test that preview code cannot read editor credentials or open private projects. Measure time to first preview, edit-to-preview latency, collaboration lag and AI response time.

## Phase 2 · Project workspaces

**Status: implemented and tested locally on OrbStack, 19 December 2026. Not deployed to Azure.** This replaces the dependency-set proposal drafted earlier the same day. Instead of a restricted package service, each project can get a full Linux workspace, like a hosted IDE.

Workspace projects run in their own container. Owners and editors open real shells and start the project with **Run**. `package.json` and lockfiles are ordinary files that anyone with edit access can change, by hand, from a shell or through Rally. Every member previews the running server in a webview. **React · instant** projects keep the bundle preview described above and need no container.

```mermaid
flowchart LR
    Browser["Editor<br/>xterm.js and webview"] -->|"Terminal WebSocket"| App["Application"]
    Browser -->|"Private preview origin"| Proxy["Webview proxy<br/>inside the application"]
    App -->|"Docker Engine API"| Engine["Docker<br/>OrbStack locally"]
    App <-->|"Bearer token, one port"| Runner["Runner :8800<br/>in the project container"]
    Proxy --> Runner
    Runner --> Server["Project server<br/>any port"]
    Runner -->|"npm, git, APIs"| Internet["Internet"]
```

### Decisions

| Question | Decision | Reason |
| --- | --- | --- |
| Where projects run | One container per project from the `workspace` Docker target: Node.js 24 on Debian with npm, git, Python 3, build tools and the runner, as the unprivileged `node` user. The home folder is a per-project volume. | Terminals, package managers and servers behave as people expect, and installed packages survive restarts. |
| Source of truth | MongoDB and Yjs stay the source for tracked files. The container disk is a working copy plus untracked state. | Multiplayer editing, history, undo, review and the agent keep working unchanged. |
| Disk to project | The runner scans once a second and reports text files that differ from the last shared version, with that version's hash. The application commits them as one history entry attributed to the member who last used a terminal. If an editor changed the same file meanwhile, it merges both edits from the last shared text. When that fails, the editor version wins and is written back to disk. | Terminal work, generators and `npm install` appear in the editor for everyone and can be undone. |
| Project to disk | Every committed change, including undo, AI approvals and manual edits, is written to the running workspace in order. Starting a workspace replays the full project and removes tracked files deleted while it was stopped. | The disk always reflects the shared project. |
| Not synced | `node_modules`, build output, caches, virtual environments, `.env` files, logs, binary files, files over 1 MB and paths listed under `ignore` in `rally.json`. | Secrets and generated files stay out of shared source, history and AI context. They remain on the workspace volume. |
| Dependencies | No separate system. **Run** installs first when `package.json` or the lockfile changed since the last successful install. | Review, history and undo cover dependency changes. Undoing a package change reverts both files on disk, and the next Run reinstalls. |
| Runner protocol | File sync, change events, shells, the shared console and the app proxy share port 8800, authenticated by a per-container token. | The same image can run behind any container host. Only the adapter that starts containers differs. |
| Webview | Each member gets an unguessable origin per project, such as `<24 characters>.preview.localhost:4500`, valid for 12 hours. The hostname is the credential. Every request rechecks membership and running state. | The app never shares cookies or storage with Code Rally or other projects, needs no third-party cookies inside the editor frame, and keeps each member's app state separate. |
| Configuration | `rally.json` sets `run`, `install`, `port`, `env` and `ignore`. Without `run`, the `dev` or `start` script in `package.json` is used. The webview uses `port`, then the first listening port. | Simple defaults that teams can override. |
| Secrets | A **Secrets** panel for owners and editors. Values are sealed with AES-256-GCM, bound to the project ID, in one `secrets` document per project, and sent to the container's memory when it starts or when they change. The run command, its install and new shells receive them as environment variables, overriding `rally.json`. A running app restarts after a change. | API keys stay out of files, history, the room state every member receives and Rally's context. Editors can already read the environment from a shell, so they can read values in the panel too. |
| Errors for Rally | The runner keeps the shared console. The webview proxy adds a small reporter script to the app's HTML pages, which sends uncaught errors, unhandled rejections, `console.error`, failed resources and fetch responses of 500 or more to the proxy and to the editor window. | Rally and the team see runtime failures without copying them from the console or browser tools. |

The workspace limits in `packages/shared` rise to 600 files, 1 MB per file and 4 MB per project, so lockfiles fit. Measure the initial room payload and AI context size with large projects before raising them further.

### Lifecycle and cost

- Nothing starts when a project or its terminal panel opens. A container starts only when an owner or editor presses **Run** or **Start workspace**. Viewers never start one. Terminals attach only to a running workspace.
- A workspace stops after `RUNTIME_IDLE_MINUTES`, 15 by default, without activity: terminal input, Run, Stop, project edits or webview requests. Open tabs, idle shells and an idle console do not count. The volume stays, so the next start is quick and installed packages remain. Containers left by an earlier API process stop after the same delay.
- Verified on OrbStack with a one-minute limit: a running Express app with its tab, console and webview open stopped by itself, Docker reported the container stopped, and the panel offered **Start workspace** again.

### Security model

- **A shell runs arbitrary code inside the project container.** All owners and editors of a project share that container and can see what the others run in it. Viewers can watch the Run console and use the webview. They cannot open shells, run or stop the project, or start containers.
- Containers drop every Linux capability and set `no-new-privileges`, with 1.5 GB of memory, one CPU, 512 processes, a 512 MB `/tmp` and capped logs. They get no Docker socket, host folders or application secrets. The runner port is published on loopback only. The bridge network disables traffic between containers. Outbound internet access stays open for package registries and APIs.
- The runner token is unique per container, grants nothing outside that container and is removed from the shell environment. The runner strips it before proxying to the app.
- Role changes and removals close the member's terminals and end their shells immediately. Deleting a project removes its container, its volume and its secrets.
- **Secrets.** Only owners and editors can read or change them, through `GET` and `POST /api/:project/secrets`, which are never cached. Viewers get 403. Names must be environment variable names and cannot replace `PATH`, `HOME` or other variables the workspace sets. Up to 100 per project, 32,000 characters each. Deployments must set `SECRETS_KEY`, 32 random bytes, from Key Vault. Without it the panel is unavailable. Local mode derives a key from the model key when `SECRETS_KEY` is unset. Rally's private commands never receive secrets, so a command that needs one, such as an install from a private registry, fails there.
- **Error reporter.** The script is served from the member's private preview origin and posts only to that origin and to `APP_ORIGIN`. It observes and changes nothing in the app. Reports are validated, capped at 30 per page load and 30 per project, and kept in memory with the project revision they were reported at. Pages are requested uncompressed so the script can be added. Pages over 8 MB and pages whose content security policy forbids same-origin scripts are served unchanged and report nothing.
- **Local caveat, verified on this Mac.** OrbStack forwards `host.docker.internal` and 0.250.250.254 to the Mac's loopback interface. Workspace code reached the compiler on port 4000, which has no authentication. The API and webview proxy refused the request. Run only trusted projects locally. Production must place workspaces on a network with no route to the application, compiler or database.

### AI agent

- **Commands.** In workspace projects Rally can use `run_command` in Edit mode. Each command runs in a private copy of the project inside the same container, outside the synced workspace. The copy is rewritten to Rally's current draft before every command. Files the command creates, changes or deletes join the draft, so `npm install antd` adds `package.json` and lockfile changes to the proposal, and **Review first** still decides what reaches the shared project. Changes to read-only files are refused and reported. Commands have no input, stop after three minutes, end every process they started, and are limited to eight per task. The copy keeps its own `node_modules` between tasks and installs only when the draft's dependencies differ.
- **Verification and tests.** Rally is told to review larger diffs, leave the project checks to `finish` or `compile`, and add or update focused tests when it changes logic, installing test tools when missing. It must never hide failures with `|| true`. Before a draft reaches review, the server also runs the draft's own `typecheck`, `test` and `build` scripts, whichever exist, in the private copy, and Rally repairs failures within the usual limits. The reply names the command that passed. Projects without such scripts say they were not checked. The Express template has a `test` script that runs `node --test` against `createApp()` from `app.js` on a free port. The React + Vite template ships TypeScript, `tsconfig.json` and Vitest with `typecheck` and `test` scripts. A lockfile written by the copy's own first install joins the draft only when the draft changed dependencies.
- **Nothing to change.** When commands show that no edit is needed, the task ends with a report of the commands run, headed "No files changed". An edit request that attempted edits and changed nothing ends as failed instead.
- **Packages without code.** A finish whose only changes are `package.json` or the lockfile, with no explanation, is sent back once to ask for the code that uses the packages. A framer-motion request had added the package, announced animations and then stopped.
- **After apply.** Replies are written before review, so they say that a running app updates on its own once the changes are applied, reinstalling and restarting when dependencies change, and that Run is needed otherwise.
- **The running app.** Every request in a workspace project includes `app`: the run status, the last 8,000 characters of the shared console as plain text, and up to 15 recent browser errors with how long ago they happened and the project revision at the time. Rally can call `read_logs` for a fresh copy during a task. Reading never starts a stopped workspace. Secret values in this output are replaced with `[secret NAME]` before it leaves the API, and `secrets` lists only the names, so Rally writes `process.env.NAME` and asks for missing keys instead of putting values in files. The Webview panel lists the same browser errors under the page, with a button that attaches one to a message.
- **Chat mode.** Chat makes one model call with a response format that has no tools, so it cannot run tools or change files. It carries the same context as other modes, including the project files and the whole conversation, so it answers questions about the code and earlier messages directly. Verified live: remembering a favourite colour from an earlier message and quoting the project's heading cost 1,641 tokens in one request.
- **Continue.** A task that stops on a step, tool, time or quota limit, a failed repair or a rejected batch keeps its draft as a stopped post: status failed, `resumable`, with its changes and its last failing check output. A cancelled task keeps nothing. A stopped draft cannot be applied. The **Continue** button, a bare "continue" from its author, or a message that carries on from that work, such as "fix the import and finish", starts a new task from it. The helper model decides the last case, and the message joins the goal. The server merges the draft onto the current files with `reconcile`, resets files that conflict, stages the rest, and gives the model the original goal, its last progress note and the failing check output as diagnostics. The earlier post closes once the new task produces a draft. Partial drafts that pass checks can be continued the same way, or reviewed. Verified live: a build stopped by its 35-second deadline kept six files across a server restart, and Continue finished it in 4 calls with checks passing.
- **Context window.** Limits follow each model's window from `contextWindow` in `backend/src/config.ts`, overridable with `AI_CONTEXT_WINDOWS`, with an optional per-request cap in `AI_CONTEXT_TOKENS`. Budgets count estimated tokens, at three bytes per token, instead of bytes. Defaults rose to 40 model steps, 120 tools, 1.5M tokens and 900 seconds per task, with three repairs, after a full app build ran out of steps halfway. Verified live on a new Vite project: an edit that previously took five to eight requests with several file reads took two requests and 6,357 tokens with no reads.
- **Identical writes.** Rewriting a file with its current text is not an error, so it cannot discard the other edits in the same step. It is reported as no change, to the team and to the model, and never counts as an edit.
- **Packages.** `add_package` writes the current published version from the public npm registry to `package.json`, sending only the package name. A large app request on an unchanged React + Vite project uses the planned five-group build of the instant starter, and its plan can name up to four packages.
- **Instant projects.** Rally is told that packages cannot be installed and answers with the alternatives. Draft checks compile every changed source file on its own as well as the app from `src/main.tsx`, so an unused new file can no longer hide a broken import. That gap let an unused `antd` component pass as "compiled successfully" in TaskMate.
- Verified live on 20 December 2026 (`tests/browser/insight-ai.spec.ts`): a Vite app crashed while rendering and its config printed a secret. Asked in Chat why the page went blank, Rally quoted the browser error with its file and line, and the console line as `Loaded token [secret API_TOKEN]`, in one request and 3,274 tokens. The secret value never reached the model.
- Agent search skips lockfiles. Commands act with the requesting editor's authority inside the container, like a shell. A prompt injected through project files could make one delete files in the shared workspace folder. Those deletions sync as an ordinary history entry and can be undone.

When dependencies in the shared project change while the app is running, from Rally, an undo or an edit, the runner reinstalls and restarts the app three seconds after the edits settle. Edits to other `package.json` fields, such as scripts, do not trigger an install.

### Verified locally

On this Mac with OrbStack (arm64, Docker 29.8.2), with the editor, API, compiler and preview shell on the host:

- `npm run check`, 84 unit tests and `npm run build` pass.
- `tests/browser/workspace.spec.ts` covers three members on an Express project in Chrome: Run installs Express and starts the server. Each member sees it on a separate origin, and the page calls the API. Viewer restrictions hold. A shell-installed package syncs `package.json` and the lockfile to another editor. An editor-created file appears on disk. Undo reverts the package on disk. Removing a member closes their access. Deleting the project removes its container and volume.
- A second test on a Vite project installs `lucide-react` from a shell, renders an icon from a component added in the editor, syncs a shell `sed` edit to the editor, and hot-reloads an editor CSS change in the webview without a full reload.
- The existing `team.spec.ts` and `agent-ui.spec.ts` still pass. All four browser tests took 43 seconds with no leftover containers, volumes or API errors.
- 20 December 2026: 111 unit tests pass. `tests/browser/insight.spec.ts` saves two secrets by pasting `.env` lines, confirms a viewer cannot read or change them and that they are absent from project state, reads one in a shell, passes the Express template's `npm test`, changes a secret while the app runs and sees the restarted app print the new value, then reports a thrown error and a 500 response from the page under the webview and attaches one to a message.

Fixed during testing: Docker's embedded DNS resolver appeared as a project port. Run blocked on `npm install`. Dev servers listening only on `[::1]` were unreachable through the proxy.

### Not done yet

- **Azure runtime adapter.** Only the Docker adapter exists.
- **Rally restarting or watching the app.** Rally reads the console and browser errors but cannot restart the app or open pages itself, so it cannot confirm a fix in the running app.
- **Key rotation for secrets.** Changing `SECRETS_KEY` makes saved secrets unreadable. The panel says so and lets editors save new values.
- **Binary files.** Images created in a shell stay on the workspace volume and do not join history.
- **React · instant with npm packages.** Use the Vite template or add a `rally.json`.
- **Multiple application replicas.** Workspace state and webview origins live in the single API process. After a restart, containers are adopted on next use and the editor requests a new webview origin.

### Path to Azure

1. Choose a container host for workspaces and implement its adapter beside `backend/src/runtime/docker.ts`, with ensure, stop and destroy plus a runner URL and token. Candidates: Container Apps dynamic sessions with custom containers (Hyper-V isolation, in preview, WebSocket support through the pool endpoint not confirmed), Azure Container Instances per project (slower start, simple isolation), or AKS with a sandboxed runtime (most control and operations). Run the workspace end-to-end tests against the chosen host before building more.
2. Isolate the network so workspaces cannot reach the application, compiler, MongoDB or Azure metadata endpoints, while allowing outbound internet. Add a compiler token as defense in depth.
3. Serve webviews from a separate wildcard domain such as `*.preview.example.com` with DNS and TLS. Set `RUNTIME_PREVIEW_DOMAIN`, `RUNTIME_PREVIEW_SCHEME=https` and the editor's `frame-src` accordingly.
4. Store `SECRETS_KEY` in Key Vault and pass it to the application. The error reporter needs the preview domain to keep serving HTML through the proxy.
5. Decide on persistent storage per project, such as Azure Files, or accept reinstalls after restarts. Set quotas, idle shutdown and cost alerts per workspace before inviting users.
