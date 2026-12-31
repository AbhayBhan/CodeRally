# Working on Code Rally

Use Node.js 24 and npm workspaces. Run commands from the repository root. On a clean checkout,
install dependencies with `npm ci`. See [README.md](README.md) for local configuration and
[ARCHITECTURE.md](ARCHITECTURE.md) for the edit, preview and agent flows.

## Where to make changes

- **Editor and chat.** Start in `frontend/src/components/`. The project connection and reconnect
  logic live in `frontend/src/services/live.ts`. Use `npm run demo` for UI work with in-memory data.
- **Shared messages.** Define protocol changes in `packages/shared/src/protocol.ts` and update
  both the sender and receiver. Keep validation and merge rules in `packages/shared/src/`.
- **API and storage.** Keep HTTP and WebSocket handlers in `backend/src/routes/`, business logic
  in `backend/src/services/` and MongoDB access in `backend/src/repository/`.
- **Rally.** `backend/src/agent/orchestrator.ts` lists the phases of a step, and each phase is a file
  in `backend/src/agent/task/`. Add behavior as a rule or phase there, and keep state in the class
  that owns it. `backend/src/agent/apply.ts` handles proposal review, conflicts and applying edits.
- **Preview and workspaces.** Instant React projects use `compiler/` and the separate `preview/`
  shell. For Vite and Express, `backend/src/runtime/` manages containers and `runner/` runs inside them.

## Editing shared projects

Keep Rally's draft separate from the live files. Serialize shared changes through the project
room in `backend/src/services/room.ts`. Run slow checks outside the room queue, then reload the
proposal and recheck permissions and the current revision before committing. A teammate may
have edited a file or rejected the proposal while the check ran.

Keep secrets out of browser bundles, model inputs, tool output and logs. Use `.env.example`
to document configuration. Preserve the separate origins for the editor, preview and webviews.

## Checking a change

- Run `npm run check` and `npm test` for TypeScript and unit tests. Neither needs credentials.
  Add regression cases under `tests/unit/`. For a focused run, use
  `node --import tsx --test tests/unit/proposals.test.ts` with the relevant test file.
- Run `npm run build` for changes that affect the editor or preview bundles.
- To test the composer with simulated responses, start `npm run dev -w frontend` and run
  `npm run test:e2e -- agent-ui.spec.ts` in another terminal.
- For Docker tests, build the image with `npm run workspace:image` and start
  `npm run local:workspaces`. Follow the [browser checks](README.md#browser-checks) for the
  relevant suite. Tests with `E2E_LIVE_AI=1` can incur Amazon Bedrock charges.

Every push to `main` runs the [deployment workflow](.github/workflows/deploy.yml). A successful
deployment restarts the services and can interrupt active workspaces.
