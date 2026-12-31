# Code Rally

Code Rally is a browser workspace where a company's team builds software together with an AI assistant called **Rally**. Everyone edits the same files live, sees who is working where, follows the conversation behind each change and tries the result in their own preview.

- **Accounts and companies.** Registering creates a company that you own. Invite people by email and role with one-time links. Every member sees every company project, with access set by their company role.
- **Three templates.** **React · instant** bundles in the browser with no install. **React + Vite** and **Node.js + Express** run in their own Linux workspace with terminals, any npm package and a per-member webview of the running server.
- **Real-time collaboration.** Yjs and Monaco with named cursors, presence, follow mode, history and undo.
- **Source downloads.** Choose **Download ZIP** in the project toolbar to save the shared source tree, including nested files and empty folders. The ZIP contains the files in the editor's Explorer.
- **Rally.** **Chat** answers questions, **Plan** explores and proposes an approach, and **Edit** changes code in a private copy of the project. It runs commands and tests there, checks its draft, has the result reviewed against the request, then delivers one diff for **Review first** or **Auto-apply**. **Comment** messages the team without AI. A task that stops early can **Continue** from its saved draft.
- **Runtime insight and secrets.** Rally sees the app's console and the team's browser errors. Secrets are encrypted environment variables that the app receives and Rally never sees.

[ARCHITECTURE.md](ARCHITECTURE.md) describes the service boundaries, the workspace security model and the path to Azure.

## Repository

| Path | Contents |
| --- | --- |
| `frontend/` | The editor: React, Vite, Monaco and Yjs |
| `backend/` | The API: Fastify, MongoDB, accounts and companies, rooms, Rally and workspace containers |
| `compiler/` | Internal esbuild service for instant projects, one time-limited child process per job |
| `runner/` | Agent inside each workspace container: file sync, shells, the Run console and the app proxy |
| `preview/` | The sandboxed preview shell, served from a separate origin |
| `packages/shared/` | Zod schemas, types and merge logic shared by every package |
| `tests/unit/` | Node tests for the agent, merges, accounts, workspaces and the compiler |
| `tests/browser/` | Playwright walkthroughs against a running local stack |
| `infrastructure/` | Bicep for the Azure foundation and application deployments, and `vm/` for the single-VM [deployment](#deployment) |
| `.github/workflows/` | Checks and deploys every push to `main` |
| `Dockerfile` | `app`, `compiler` and `workspace` image targets |

### Backend layout

| Folder | Role |
| --- | --- |
| `main.ts`, `server.ts` | Start-up and shutdown; the Fastify server with security headers, origin checks and JSON errors |
| `config.ts`, `telemetry.ts` | Validated environment settings; optional Application Insights metrics |
| `routes/` | HTTP and WebSocket handlers only: `auth`, `company`, `projects`, `workspace` (webview, secrets, terminals) and `live` (the project connection) |
| `services/` | Business logic: accounts, sessions, companies, project access, the in-memory project `room`, actions, builds, secrets, templates and `ai.ts`, which admits and runs Rally tasks, and `allowance.ts`, the daily token limits |
| `repository/` | MongoDB: the client, collections, transactions and the single-writer application lease |
| `agent/` | Rally: the step loop (`orchestrator.ts`) and its phases (`task/`), instructions, tools and the in-memory draft, the Amazon Bedrock clients (`bedrock.ts`) and request queue, context budgets, memory, draft checks, review, apply and merge |
| `runtime/` | Workspace containers: the Docker adapter, container spec, file sync, terminals, the webview proxy and the browser error reporter |
| `utils/` | Small helpers: hashing, passwords, sealed secrets, Yjs documents and input validation |

### Frontend layout

| Folder | Role |
| --- | --- |
| `main.tsx`, `App.tsx` | Entry point and routes |
| `pages/` | Log in and sign up, invitation, company, dashboard, project join and the project workspace |
| `components/` | `chat/` (conversation, messages, composer controls, context meter, memory), `editor/` (Monaco editor and file tree), `workspace/` (preview, terminals, review, secrets, team), `dashboard/`, `company/` and generic `ui/` |
| `services/` | `api.ts` for JSON requests and `live.ts`, the real-time project client with offline recovery |
| `hooks/`, `utils/` | Theme and form hooks; formatting, colors and company roles |
| `styles/` | Stylesheets by area, imported in cascade order from `index.css` |
| `demo/` | In-memory API and project for `npm run demo`, which needs no backend |

## Roles

| Company role | In every company project |
| --- | --- |
| Owner | Everything an admin can do. Manages admins. Cannot be removed. |
| Admin | Project owner: edits, runs, uses Rally, reviews and undoes changes, invites, and manages members and viewers |
| Member | Project editor: edits files, runs the app, opens shells, uses Rally and reviews or undoes changes |
| Viewer | Reads files, conversations and history, follows teammates and uses the preview. Cannot create projects. |

Project owners can also invite someone to one project as an editor or viewer with a single-use link. Removing a person from the company ends their sessions and closes their terminals.

## Running locally

Use Node 24 with npm workspaces. Dependencies are locked in `package-lock.json`. On a clean checkout run `npm ci`. For local development copy `.env.example` to `.env` at the repository root. Keep credentials out of browser variables, build arguments, logs and source control.

For local testing without Docker, set the MongoDB URI and a [Bedrock API key](#models), keep the loopback URLs in the example and run `npm run local`. Open [Code Rally](http://localhost:5173) and register a company, or log in. The API, compiler, editor and preview run on this computer. Project data uses the configured MongoDB cluster with `_local` appended to the database name. AI requests go to Amazon Bedrock and are billed.

Accounts use an email and password, and there is no other way in. Whoever registers at `/signup` creates their own company and owns it. They invite others from the Company page with one-time links; an invited person joins that company instead of creating one. Local mode still requires the API's explicit `--local` flag and loopback origins. To test a team, use a separate browser profile or private window for each person. Browser tests register throwaway `E2E Company …` owners with `@example.com` addresses through `tests/browser/accounts.ts`.

## Project workspaces

**React + Vite** and **Node.js + Express** projects, and any project with a `rally.json`, run in their own container with terminals, npm and long-running servers. Locally this uses Docker, which is OrbStack on macOS.

```sh
npm run workspace:image
npm run local:workspaces
```

The first command builds `rally-workspace:dev` from the `workspace` Dockerfile target. Rebuild it after changing `runner/`. Workspaces made from an older image are recreated on next use and keep their volumes. `local:workspaces` runs `npm run local` with `RUNTIME_PROVIDER=docker`. Add that setting to `.env` to make it the default.

- Pick a template in **New project**. A workspace project opens with **Console** and **Shell** tabs. **Run** installs dependencies when `package.json` or the lockfile changed, then starts the run command. Owners and editors can open several shells. Shells survive a page reload. Viewers can watch the console and use the webview only.
- `package.json` is an ordinary file. Edit it by hand, run `npm install` in a shell, or ask Rally. When dependencies change while the app is running, the workspace reinstalls and restarts it automatically.
- In Edit mode Rally can run shell commands such as `npm install`, builds and tests in a private copy of the project that contains its draft. Resulting file changes, including `package.json` and the lockfile, join its proposal. It writes tests when it changes logic, and every draft is checked with the project's `typecheck`, `test` and `build` scripts, whichever exist, before review. New React + Vite projects include TypeScript and Vitest for this. Older projects get the same checks once those scripts are added. Text files created or changed in a shell appear in the editor for everyone within about a second and can be undone from history. `node_modules`, build output, `.env` files, logs, binaries and files over 1 MB stay in the workspace only.
- **Secrets** (the key icon, owners and editors) holds API keys and other environment variables. Paste `.env` lines into a name to add several. Values are encrypted and reach the running app, its install and new shells as environment variables, never project files, viewers or Rally. Saving restarts a running app. Read them with `process.env.NAME`.
- Rally sees the running app: its status, the end of the shared console and errors from the team's browsers, such as uncaught exceptions, `console.error` and failed requests. Every message, Chat included, carries them, and Edit and Plan can refresh them with `read_logs`. Secret values in that output are replaced with `[secret NAME]`. The webview lists the same browser errors under the page. The sparkle button attaches one to a message.
- The Node.js + Express template keeps its routes in `app.js`, starts them from `server.js` and tests them with `node --test` in `test/`, so `npm test` checks Rally's drafts there too.
- Configure a project with `rally.json`. Without `run`, the `dev` or `start` script is used. The webview uses `port`, then the first port the app listens on.

```json
{ "run": "npm run dev", "install": "npm install", "port": 5173, "env": { "NODE_ENV": "development" }, "ignore": ["tmp"] }
```

- Each member's webview has a private address such as `http://<random>.preview.localhost:4500`. Chrome resolves `*.localhost` to this computer. **Open preview in new tab** works without signing in again for 12 hours.
- Opening a project never starts a container. **Run** or **Start workspace** does, for owners and editors only. A workspace stops after 15 minutes without terminal input, runs, edits or webview requests, even with tabs open. Containers are named `rally-ws-<project id>`, with a volume of the same name. `docker ps --filter label=rally.managed=1` lists them. Deleting a project removes its container and volume. Removing a volume loses only untracked files such as `node_modules`, which the next Run reinstalls.
- Only open trusted projects locally. OrbStack lets containers reach services on this Mac, including the unauthenticated compiler. See the workspace security model in [ARCHITECTURE.md](ARCHITECTURE.md#security-model).

## Using Rally

- **Chat** answers in one request. It already has the project files, the whole conversation, including what earlier tasks read, ran and changed, and recent changes by anyone. It changes nothing.
- **Plan** can list, search and read files, ask questions and propose an approach. **Implement plan** links the saved plan to a new Edit message.
- **Edit** works in a private copy of the project. Rally can read every file and edit the files you allow ("N editable"). In workspace projects it can run commands such as `npm install`, builds and tests in that copy; files they change join its draft. Every draft is checked before review: instant projects with the esbuild compiler, workspace projects with their own `typecheck`, `test` and `build` scripts. When you ask for tests, a real new test case must be added. Failures go back to Rally to repair until `AI_REPAIRS` repairs in a row have not helped.
- **Review.** For larger changes and requests with several parts, a separate call compares the request with the actual changes and ends the reply with a checklist: ✓ done, ◐ partly, ✗ missing, ⊘ not possible. Missing items go back to Rally once. It reads only code, so anything that has to be seen or tried is marked ○ and never ticked.
- **Looking at the app.** In workspace projects, once changes are applied, Rally starts the app if it is not running and looks at the page in your open **Webview**. The page reloads and shrinks for a few seconds while it takes pictures of itself. On a page that is mostly one canvas, such as a game, Rally presses start and goes forward for a moment. In a project with a 3D or game library, it also presses a start button that comes before the canvas. It presses nothing on other pages. The reply ends with **Seen in the running app** and what was there. Rally starts a repair by itself only when the page proves that something is wrong, such as an uncaught error, a blank page or a scene that does not draw: at most two per request and 50,000 tokens each, within the same token limit. Anything else that looks wrong is marked **may not be right** and left to you, because a picture can be misread. With **Review first**, the look comes after **Apply**, and a repair waits for your approval like any other change. If the project or its Webview is closed, the reply says **Not checked in the running app**. A tab in the background is checked when you return to it, and a new message from you ends the check. Pictures go to the vision model on Bedrock and are not stored. They can contain whatever the page shows, so do not put real customer data in a test app.
- **No files changed.** An edit that ends without changing a file is asked for once more, then marked failed. A question answered in Edit mode is tagged **No files changed**.
- **Review first** waits for an owner or editor to apply or reject the file-by-file diff. **Auto-apply** applies a clean finish at once. Either way the change is merged onto the current files, rechecked if teammates changed them meanwhile, and recorded as one history entry that can be undone. Overlapping edits are never overwritten: the proposal shows both versions for an editor to resolve.
- **Progress.** A running task shows what Rally is doing and for how long: thinking, writing a named file, checking the draft or running a command. Its private reasoning is not shown.
- **Continue.** A task that stops on a limit or its deadline keeps its draft and is marked **Stopped**. **Continue**, or a message that says "continue", picks it up with the failing checks attached. A reply Rally cannot use is asked for again, up to twice in a row, before the task stops.
- **Conversations** are listed in the picker newest first, with who is in each and where Rally is working. New conversations are named from their first message by a small call to GPT-OSS 20B.
- **Context meter.** Shows how full the model's window was on the last task's largest request, what filled it, and the total tokens spent in the conversation.
- **Daily limits.** From 80% of a daily token limit, a notice above the message box says whose limit it is, what is left and when it resets. A model whose own limit is used up cannot be picked until the reset. The context meter lists today's use.
- **Project memory** holds shared guidance across conversations. Owners and editors can edit it and accept Rally's suggestions. Use `/remember text` and `/forget text` in Plan or Edit without calling AI. Do not save secrets.
- Rally looks at one page, for a few seconds. Try out the behavior that matters to you after a change is applied. **React · instant** projects are compiled but not looked at.

## Models

Every model runs on Amazon Bedrock with one API key. Owners and editors pick one next to the file selector in chat.

| Name in `AI_MODELS` | Bedrock model ID from Mumbai | Price per 1M tokens in / out | Daily limit per company |
| --- | --- | --- | --- |
| `minimax-m2.5` | `minimax.minimax-m2.5` | $0.36 / $1.44 | 1M tokens |
| `glm-5` | `zai.glm-5` | $1.20 / $3.84 | 1M tokens |

**Company limits.** `companyTokens` in `backend/src/agent/models.ts` lists the models that each company can use for only so many tokens a day. Add a model there to limit it. A model that is not listed counts only toward the daily limits for each person and the whole server.

**Vision model.** `qwen3-vl` (`qwen.qwen3-vl-235b-a22b-instruct`, $0.62 / $3.13) looks at pictures of the running app, and nobody can choose it in chat. One look is two short calls, about 3,000 tokens or $0.004. The first call describes the pictures without knowing the request, because a model that knows it tends to see what was asked for. The second compares that description with the request. The server's Bedrock key needs access to this model. Without it, replies say the app was not checked.

**Helper model.** `gpt-oss-20b` (`openai.gpt-oss-20b`, $0.08 / $0.35) makes small decisions beside the chosen model, and nobody can choose it in chat. It names conversations, decides whether a message continues an unfinished draft, spots replies that stop partway, and gives a second opinion when Rally goes in circles. The tokens of both count toward the person's daily limit, and a task goes on without them when they fail. The decisions are in `backend/src/agent/helper.ts`.

The prices are AWS's list prices for `ap-south-1` in December 2026, before tax. From Mumbai, all of them process requests inside India. IDs and context windows are in `backend/src/agent/models.ts`; a new model also needs a display name in `packages/shared/src/models.ts`.

**API key.** Set `BEDROCK_API_KEY` to a long-term Amazon Bedrock API key whose IAM user may only call these models. It needs `bedrock-mantle:CallWithBearerToken` and `bedrock-mantle:CreateInference`. The account must have access to each model in Bedrock.

The choice applies to the next AI message and is remembered per account in this browser. Each new reply shows which model handled it. Switching keeps the conversation and shares the same usage limits. Comments go to teammates only.

| Setting | Value |
| --- | --- |
| `APP_ORIGIN`, `VITE_APP_ORIGIN` | Same exact editor origin, locally `http://localhost:5173`. Only the public origin is compiled into the preview shell. |
| `PREVIEW_ORIGIN` | Separate shell host, locally `http://127.0.0.1:5174`. Use a different hostname to isolate cookies. |
| `COMPILER_URL`, `PORT` | Internal compiler origin, locally `http://127.0.0.1:4000`, and API port 3000. Local Vite proxies `/api` including WebSocket upgrades. |
| `MONGODB_URI`, `MONGODB_DB` | Atlas or a transaction-capable replica set. Use a dedicated database per environment with index, transaction and GridFS access. |
| `BEDROCK_API_KEY`, `BEDROCK_REGION` | Amazon Bedrock API key and region, by default `ap-south-1`. See [Models](#models). |
| `AI_MODELS` | Comma-separated models to offer, by default every model in the [Models](#models) table. The first is the default. |
| `AI_USER_REQUESTS`, `AI_USER_TOKENS` | Daily limits for each person: 40 requests and 2,000,000 tokens. |
| `AI_GLOBAL_TOKENS` | Daily token limit for the whole server, 5,000,000 by default. All daily limits reset at 00:00 UTC and count input, cached input and output alike. Operators can set `aiAllowanceExempt: true` on a single account document to lift its personal limits. The model and server limits still apply to it. |
| `AI_OUTPUT_TOKENS` | Maximum output per call, 32,000 tokens by default, which includes the model's reasoning. MiniMax M2.5 returns at most 8,000. |
| `AI_CONCURRENCY`, `AI_PAUSED` | Simultaneous tasks across the server and an operator pause switch. Restart after changing environment settings. |
| `AI_MODEL_CONCURRENCY` | Requests one model may serve at once across all tasks, 3 by default. Further requests wait in turn. Set to 1 if Bedrock often answers with rate limits. |
| `AI_INVESTIGATOR` | On by default. When Rally is stuck before its first edit, a second agent looks for the cause in its own conversation and returns it with the lines to change. Stuck means three steps of only reading, a step without actions, a repeated step, or a question about a reported problem that the code can answer. Once per task, at most eight model calls, counted in every token limit. `false` turns it off. |
| `AI_REQUEST_GAP_MS` | Defaults to 500 ms between the end of one model response and the next waiting request to the same model, including retries. A longer wait after a rate limit takes precedence. Set to 0 to disable the extra pause. |
| `AI_TASK_CALLS`, `AI_TASK_TOOLS`, `AI_TASK_SECONDS` | Defaults of 40 model steps, 120 tool operations and 900 seconds per task, enough to build a small app from a template. HTTP 429 responses are retried after the wait Bedrock names, or after 5 seconds growing to a minute, up to eight times per task, while the task has time left. |
| `AI_TASK_TOKENS`, `AI_REPAIRS` | Defaults of 300,000 total tokens for one request, including the repairs Rally starts after looking at the app, and three repairs in a row that do not help. The server checks a conservative upper bound before each call, so a run can stop below the token limit. Each task counts once toward daily requests. Every model call consumes the shared token allowances. |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Optional Application Insights export. HTTP metrics use route patterns. Build and usage events go to process logs. |
| `RUNTIME_PROVIDER` | `none` keeps workspaces off. `docker` starts project containers through the local Docker engine. |
| `RUNTIME_DOCKER_SOCKET`, `RUNTIME_IMAGE` | Optional socket path, by default OrbStack's when present, and the workspace image, by default `rally-workspace:dev`. |
| `RUNTIME_MEMORY_MB`, `RUNTIME_CPUS`, `RUNTIME_PIDS`, `RUNTIME_IDLE_MINUTES` | Per-container limits, by default 1536 MB, one CPU and 512 processes, and the idle shutdown delay, by default 15 minutes. |
| `RUNTIME_PREVIEW_PORT`, `RUNTIME_PREVIEW_DOMAIN`, `RUNTIME_PREVIEW_SCHEME` | Webview proxy, by default `http://<random>.preview.localhost:4500`. Use a separate wildcard domain with HTTPS in deployments. |
| `SECRETS_KEY` | 32 random bytes, base64 or hex, that encrypt project secrets. Required for the Secrets panel in deployments, from Key Vault. Local mode derives one when unset. Changing it makes saved secrets unreadable until editors save them again. |

## Testing

```sh
npm run check   # TypeScript across every package
npm test        # unit tests in tests/unit, no external services
npm run build   # type check, then the production editor and preview builds
```

`npm run check` and `npm test` need no credentials. The preview build reads `VITE_APP_ORIGIN`. `npm run dev` starts all four processes against live services without the local shortcuts: open the exact configured editor origin, and use a disposable development database and conservative AI allowances.

### Browser checks

To check the composer without MongoDB or AI, run `npm run dev -w frontend` and then `E2E_CHANNEL=chrome npm run test:e2e -- agent-ui.spec.ts`. This test uses simulated API and WebSocket responses.

While `npm run local` is running, execute these from another terminal. The first command uses three independent Chrome contexts. The second submits two live tasks that can each make multiple billable model calls on a fresh starter project, switching to the second model when available. It checks proposal review, compilation, model selection after reload and rejection of unknown models. Each walkthrough deletes its temporary project. Omit `E2E_CHANNEL=chrome` to use Playwright's installed Chromium.

```sh
E2E_LOCAL=1 E2E_CHANNEL=chrome npm run test:e2e -- team.spec.ts
E2E_LOCAL=1 E2E_CHANNEL=chrome E2E_LIVE_AI=1 npm run test:e2e -- local-ai.spec.ts
```

With `npm run local:workspaces` running, the workspace walkthrough creates Express and Vite projects, checks that opening a project starts nothing, installs packages from the public npm registry, exercises shells, Run, webviews, sync, undo and roles, and deletes its projects, containers and volumes. It makes no model requests. To also check idle shutdown, start the stack with `RUNTIME_IDLE_MINUTES=1` and add `E2E_IDLE=1`. That test takes about three minutes and stops any other idle workspace on the stack.

```sh
E2E_LOCAL=1 E2E_WORKSPACE=1 E2E_CHANNEL=chrome npm run test:e2e -- workspace.spec.ts insight.spec.ts
```

`insight.spec.ts` covers secrets, viewer restrictions on them, the Express template's `npm test`, restarting with a changed secret, and browser errors under the webview. `insight-ai.spec.ts` makes one billable Chat request and checks that Rally quotes a browser error and console output with the secret value hidden.

This live walkthrough makes one billable request. On a new React + Vite project it asks Rally for a helper with tests and expects a reviewed proposal whose checks passed.

```sh
E2E_LOCAL=1 E2E_WORKSPACE=1 E2E_LIVE_AI=1 E2E_CHANNEL=chrome npm run test:e2e -- workspace-ai.spec.ts insight-ai.spec.ts
```

`continue-ai.spec.ts` checks that a stopped task keeps its draft across a server restart and that Continue finishes it. It runs in two billable phases. The first phase may need a second run before it stops with a draft:

```sh
AI_TASK_SECONDS=35 npm run local:workspaces
E2E_CONTINUE=stop E2E_LOCAL=1 E2E_WORKSPACE=1 E2E_LIVE_AI=1 E2E_CHANNEL=chrome npm run test:e2e -- continue-ai.spec.ts
# restart without AI_TASK_SECONDS
npm run local:workspaces
E2E_CONTINUE=continue E2E_LOCAL=1 E2E_WORKSPACE=1 E2E_LIVE_AI=1 E2E_CHANNEL=chrome npm run test:e2e -- continue-ai.spec.ts
```

Set `E2E_AI_MODEL` to a name from [Models](#models) to use the same model for both live edits. The following additional walkthrough makes two billable tasks on that model. It checks a read-only plan, linked implementation with restricted edits, creation of a nested component and real button interactions in the preview.

```sh
E2E_LOCAL=1 E2E_CHANNEL=chrome E2E_LIVE_AI=1 E2E_AI_MODEL=minimax-m2.5 npm run test:e2e -- local-plan.spec.ts
```

### Company walkthrough

`company.spec.ts` signs up a company owner, creates a company project, invites a member and a viewer through one-time links, and checks their access, a role change, a removal that ends the person's session, a wrong password and a duplicate sign-up. It needs only `npm run local` and makes no AI calls. Test companies are named `E2E Company …` with `@example.com` addresses.

```sh
E2E_LOCAL=1 E2E_CHANNEL=chrome npm run test:e2e -- company.spec.ts
```

Set `E2E_ORIGIN` for a deployed development environment. The walkthrough creates a project, checks collaborative editing, permissions, preview independence and removal, then requests deletion of its own project. It makes no model requests.

## Deployment

Code Rally runs on one Azure VM, `coderally` in resource group `coderally-rg` (Central India, Standard_B2ats_v2 with 1 GB of memory and 4 GB of swap). Caddy serves HTTPS and renews certificates. MongoDB stays on Atlas and the models on Amazon Bedrock. The files are in `infrastructure/vm/`.

| Host | Serves |
| --- | --- |
| `https://app.4-187-162-40.sslip.io` | The editor and API, `rally-api` on port 3000 |
| `https://shell.4-187-162-40.sslip.io` | The preview shell, `preview/dist` with the headers its build defines |
| `https://<address>.preview.4-187-162-40.sslip.io` | Webviews through the proxy on port 4500. Caddy gets a certificate on first use, only for addresses the API has issued |
| `coderally.centralindia.cloudapp.azure.com` | SSH as `azureuser`, allowed from the owner's IP only |

The sslip.io names resolve to the VM's static IP. If the IP ever changes, update `/etc/caddy/rally.env` and the origins in `/opt/coderally/.env`. If your own IP changes, edit the `AllowSSHFromAdmin` rule in `coderally-nsg`.

**Deploying.** Every push to `main` runs `.github/workflows/deploy.yml`, and **Run workflow** in the Actions tab redeploys. It runs `npm run check` and `npm test` and builds the editor, because bundling Monaco needs more memory than the VM has. Then it signs in to Azure with OpenID Connect, opens port 22 to the runner's address, and runs `infrastructure/vm/deploy.sh` with a deploy key that can do nothing else. The script checks out the commit, runs `npm ci`, installs the editor build it received, builds the preview shell, rebuilds the workspace image when `runner/` or the `Dockerfile` changed, restarts the services and fails unless `/health` answers. A restart marks running Rally tasks as failed. Deploys cannot install system files, so after changing a unit, `firewall.sh` or `rally-deploy`, run `sudo bash /opt/coderally/infrastructure/vm/setup.sh` on the VM.

The workflow uses the repository secrets `VM_HOST`, `VM_USER`, `VM_SSH_KEY`, `VM_KNOWN_HOSTS`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID`. Its Azure identity, `coderally-github-deploy`, can change only `coderally-nsg`.

**Logs and services.**

```sh
ssh azureuser@coderally.centralindia.cloudapp.azure.com
journalctl -u rally-api -f        # API, webview proxy, workspaces and Rally
journalctl -u rally-compiler -f
journalctl -u caddy -f            # HTTPS and certificates
sudo systemctl restart rally-api  # after editing /opt/coderally/.env
docker ps --filter label=rally.managed=1
```

**Settings and isolation.** `/opt/coderally/.env` belongs to `deploy` and is readable by the `rally` service group only. Production uses the database named in `MONGODB_DB` without the `_local` suffix. `rally-firewall.service` stops workspace containers from opening connections to any port on the VM, including the unauthenticated compiler, and from reaching 169.254.169.254, the WireServer beyond DNS and private ranges. They keep internet access for npm. The compiler runs as a throwaway user without the Docker socket or `.env`.

## Release walkthrough

Test with two signed-in browsers and a viewer. Have both editors change the same file, try both AI modes, intentionally overlap a manual edit with an AI change, and undo an independent AI edit. Verify that the team sees the same build and no work disappears. Disconnect and reconnect one editor, trigger an AI limit, break and repair a build, and remove the viewer from the company while their session is open.

Also run cancellation, revision requests, undo after a later edit, a service restart during edits and a stopped task followed by Continue. Verify preview isolation, origin checks, network restrictions, keyboard navigation, contrast and narrow layouts in real browsers. Measure time to first preview, save latency, shared refresh, AI streaming and database growth.

## Roadmap

**Before the first Azure deployment**

1. **Workspace host on Azure.** Choose Container Apps dynamic sessions with custom containers, Container Instances or AKS with a sandboxed runtime, confirm WebSocket support, and implement its adapter beside `backend/src/runtime/docker.ts`. Decide on volume storage, quotas and cost alerts per workspace.
2. **Network isolation.** Workspaces must not reach the application, compiler, database or Azure metadata endpoints. Add a token to the compiler service as defense in depth.
3. **Webview domain.** Serve webviews from a wildcard HTTPS domain such as `*.preview.example.com` and set `RUNTIME_PREVIEW_DOMAIN` and `RUNTIME_PREVIEW_SCHEME=https`.
4. **Secrets key.** Store `SECRETS_KEY` in Key Vault and pass it to the application.
5. Validate the Bicep templates, then run the release walkthrough in a development environment.

**Product**

- Password change and reset, email verification, and invitation emails. Invitations are copy-and-send links today.
- Rally trying out the running app: opening other pages, filling in forms and checking a fix step by step. Today it looks at one page.
- Large games and 3D apps that work on the first try. The files pass their checks, but starting, input and the animation loop often need another message.
- Looking at the page in **React · instant** projects.
- Automatic summaries for very long conversations near the context limit.
- Key rotation for `SECRETS_KEY` without re-entering secrets.
- Binary files from shells in history, and npm packages in **React · instant** projects.
- More than one application replica. Workspace state and webview addresses live in the single API process today.

**Known limitations**

- Locally, on OrbStack, workspace code can reach services on the Mac, including the unauthenticated compiler on port 4000. Open only trusted projects locally.
- Changing `SECRETS_KEY` makes saved secrets unreadable until editors save them again.
- The Azure VM has 1 GB of memory and 4 GB of swap. Workspaces are limited to 768 MB each, so run one or two at a time. If they are too slow, set `RUNTIME_PROVIDER=none` to offer only React · instant projects.
- On the VM, a new webview address waits a few seconds on first load while Caddy gets its certificate. Addresses change after each deploy, because they live in the API's memory.

## Implementation choices

- The durable source is one Yjs document per file. MongoDB acknowledges transactions before the server emits saved status. Every 40th update or a large update replaces the snapshot. The client replays queued updates over the latest room snapshot after reconnect. Pending copies in IndexedDB are scoped to account, project and browser tab. A deleted file or rejected edit offers a download.
- The application uses one leased writer and a serial queue per project. Membership changes close removed connections and abort ineligible AI jobs. A new Container Apps revision fences the old writer. Validate failover and rollback before production.
- The preview entry is `src/main.tsx`, mounted at `#root`. Supported imports include React and React DOM 19.2.3, `react-dom/client`, `react/jsx-runtime`, relative TS, TSX, JS, JSX, JSON, CSS, SVG and TXT. Source is LF text. React · instant projects cannot add dependencies or plugins. Workspace projects use `package.json` and run any toolchain.
- Limits are 600 files and folders, 1 MB per file, 4 MB of project text and 5 MB per compiled artifact. The compiler accepts two jobs per replica with a ten-second child deadline. Previous artifacts become eligible for cleanup after an hour. Deleting a project immediately removes application access.
- Each step of a task is one self-contained message, built from the current state: the files and line ranges that matter now, an outline of the others with line numbers, a one-line log of earlier steps, failed checks and the request. Earlier steps are not sent again, so a step costs about the same at the end of a task as at the start. A large build is planned first and written in groups of files. Errors go back with only the code around them. The conversation adds its last three turns and one line for each older turn. A request can use the model's context window, 256k tokens for every model people can choose, configurable with `AI_CONTEXT_WINDOWS` and capped with `AI_CONTEXT_TOKENS`, but an ordinary step needs 3,000 to 25,000. Lockfiles stay out. Each reply shows the context it used, and the composer shows a meter for the current conversation. Keep secrets out of project files. A draft can change up to 24 files. A complete proposal commits atomically. Any conflict holds the set for review.
- History stores before and after text for each saved change. Benchmark storage and set retention and backup policies before operating at scale.

## Azure

Use separate resource groups and settings for development and production. Validate Bicep, permissions, quotas, regional support, alert metric availability, HTTPS routing and projected spend before provisioning.

1. `infrastructure/foundation.bicep` defines Log Analytics, Application Insights, a Container Apps environment, Container Registry, separate pull and application identities, Key Vault and its read role, and Static Web Apps. The models run on Amazon Bedrock, outside these templates.
2. Configure Atlas on Azure separately. Verify Atlas networking, backups and restores. Put the URI and the Bedrock API key in the environment's vault as `mongo-uri` and `model-key`.
3. Build the `app` and `compiler` Docker targets from the repository root in a trusted pipeline. Push images to the `registryHost` output with a separate publishing principal. Supply full references pinned by digest to `infrastructure/apps.bicep`. Both services use a pull-only identity scoped to this registry. The compiler has internal ingress and receives no application identity or application secrets.
4. Use the foundation's `appOrigin` output for `APP_ORIGIN` and `VITE_APP_ORIGIN`. Build the preview workspace and publish only `preview/dist` including its generated header configuration to the separate static site. The API image includes the compiled editor. Keep one warm application replica.
5. Run the [release walkthrough](#release-walkthrough) in development. Confirm session expiry, diagnostic redaction, token accounting against the AWS bill, and an AWS budget alert, before enabling production access.

## License

Code Rally is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). You may read, run and change the code for noncommercial purposes. Commercial use requires a separate license from the copyright holder.
