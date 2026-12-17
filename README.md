# loom-code

A thin runner that executes a coding task in an OpenCode fork under a policy Loom compiled.
Loom proposes and holds the lease; loom-code enforces the policy IR (`src/ir.ts`) with the same
verdict function as Loom's (`src/verdict.ts`, held to `corpus/policy_corpus.json`). See Loom's
ADR 0016 (delegated execution). Fork patches: `PATCHES.md`; pinned fork commit: `FORK_PIN`.

## CLI contract

```
loom-code run --ir <ir.json> --task <text> --workspace <git worktree> --run-dir <dir> [--session <id>] [--watch [port]] [--log <file>]
```

Prints one JSON line on stdout and exits:

- success, exit 0: `{"session": ..., "message": ..., "usage": {"input_tokens", "output_tokens", "total_tokens"}}`
- failure, exit 1: `{"error": ..., "session": ...}` (`session` is null when none was made)

It never commits, and refuses a workspace that is not the root of a git worktree. It requires the
OS sandbox (`src/sandbox.ts`) and never runs without it. OpenCode's own state lives under
`<run-dir>/opencode` (XDG dirs are pointed there), spawned processes get `TMPDIR=<run-dir>/tmp`, and
the audit outbox is `<run-dir>/outbox.jsonl` with its shipped offset in `<run-dir>/outbox.shipped`.
The model key is read from the provider's usual env var by OpenCode; there is no proxy.

## How the fork is consumed

The fork's packages use `workspace:*` and `catalog:` dependencies that only resolve inside its
monorepo, but their `exports` point at TypeScript sources and `bun install` has been run there.
So loom-code imports `packages/sdk/src/index.ts` by path from the checkout (`OPENCODE_FORK`, default
`../opencode`) at run time (`src/fork.ts`), and bun resolves everything below it from the fork's own
`node_modules`. Nothing is built, installed into loom-code, or modified in the fork.

Type-checking the fork's sources from here takes ~25 s and reports hundreds of errors under
loom-code's strictness, so `src/fork.ts` declares the narrow shapes loom-code uses (hooks, session
calls). `test/run.test.ts` drives the real fork through those hooks, and `FORK_PIN` plus
`test/fork-pin.test.ts` catch a fork that moved.

Seams used (all read in the fork's source): `tool.hook("execute.before")` (a throw refuses the call),
`permission.hook("evaluate")` (an `ask` becomes `deny`: OpenCode never prompts), `session.hook("model.request")`
(`refuse`, fork patch 1), `shell.hook("create.before")` (rewritten to run under the sandbox), and
`experimental.session.wait`.

## Enforcement notes

- Spawned commands run under `sandbox-exec`; only the workspace and `<run-dir>/tmp` are writable (not the rest of the
  run dir: the outbox, shipped offset and IR are out of the shell's reach). The shell's environment drops the variable
  named by `loom.token_env`, the provider keys listed in `src/env.ts`, and every name ending `_API_KEY`, `_TOKEN`,
  `_SECRET`, `_SECRET_KEY`, `_ACCESS_KEY` or `_PASSWORD`.
- OpenCode's `edit`, `write` and `patch` tools run in-process, outside the sandbox, so the `execute.before` veto
  refuses any whose path (symlinks resolved, `patch` hunks and `Move to` included) leaves the workspace. Reads outside it are allowed.
- `budget.max_calls` and `budget.max_tokens` count the whole run tree: the parent and every child session.
- Loom stream: the run learns of lease changes and escalation releases over one WebSocket to `WS /stream`
  (subprotocols `["loom.bearer", <run token>]`), opened at the start and closed at the end. A revoked lease is honored
  only until its event arrives. On a disconnect it reconnects (backoff 0.5 s doubling to 5 s) and re-reads the lease and
  each pending escalation once; a decision waits up to 10 s for the connection, then denies ("Loom stream unavailable").
  Close 1008 (token invalid or revoked) denies everything from then on. Escalations fail closed after 600 s.
- Requests per run: 1 lease GET + 1 GET per escalation + 1 WebSocket, plus the outbox POSTs.
- A complete outbox line that is not valid JSON halts shipping (retrying cannot fix it): lines before it are shipped,
  the run ends `{error, session}` exit 1 with `audit outbox cannot be shipped`.

## Children

Each `children.agents` alias becomes an OpenCode subagent (`src/children.ts`, wired in `src/plugin.ts`):
`ctx.agent.transform` sets `mode: "subagent"`, the description, and `instructions` (the agent field the fork
appends to its default prompt); `experimental.subagent_depth` is set from `children.max_depth` (`src/run.ts`).
Child calls go through the same veto with `agent {name: alias, depth}`; a declared child's calls are judged by
the parent's rules and the child's own table, the stricter standing. `max_children` counts live spawns per parent
and denies past it; `ttl_seconds` interrupts the child (and its live children) via `session.interrupt`; the parent's
`experimental.idle` hook waits for live children, because `session.wait` alone would end the run under them; run.ts repeats wait until the root is idle with no live child anywhere in the tree (an escalation-blocked child is live). The fork itself delivers a finished child's final text to the parent and wakes it.
`report_to_parent` (child agents only) puts a steer message in the parent's inbox with `session.synthetic`.
A child never outlives its parent. A child field the IR does not define is refused at load. `background: false`
cannot be honored (the fork's subagents always run in the background) and refuses the IR at load.

## Watching a run

`--log <file>` (default `<run-dir>/events.jsonl`) appends one JSON line per happening, so `tail -f` follows a run:
text coalesced per message part, `tool_call` with its `verdict` and `outcome` (from the outbox lines), `tool_result`,
`subagent_spawned`, `busy`/`idle` per session, `report` (a child's `report_to_parent`). Never the environment or a token.

`--watch [port]` (or `LOOM_CODE_WATCH=1`, or `LOOM_CODE_WATCH=<port>`, which needs no Loom change: Loom's harness
passes its environment through) serves the embedded OpenCode host's own HTTP routes on `127.0.0.1` (ephemeral port by
default) behind a random per-run password, and prints one line to stderr before the task starts:

```
watch: OPENCODE_SERVER_PASSWORD=<password> opencode --server http://127.0.0.1:<port> --session <session id>
```

Run that line in a terminal to watch the model's output, each tool call, and subagents in the OpenCode TUI. A message
typed there is a user message to the session (steering); the TUI's abort interrupts the turn and the run ends as `{error, session}`
with its outbox whole. Governance is unchanged: every tool call still passes the plugin, and no permission request can
reach the TUI because `evaluate` turns each `ask` into `deny` before one exists. The server stops when the run ends; without
`--watch` nothing listens.

## Development

```
bun install
bun test
bunx tsc --noEmit
```

`LOOM_REPO=<loom checkout>` makes the tests also check the vendored corpus against Loom's.
`OPENCODE_FORK=<fork checkout>` (default `../opencode`) makes them check the fork is at `FORK_PIN`.

## The Loom Code app

A project is a repo root and its main bundle: bundles live in `<root>/loom/` (committed), Loom's data and secrets in `<root>/.loom/` (ignored); one Loom runs per project with cwd = the root. Add one from OpenCode's Add server menu ("Add Loom project…"); the list is saved across launches. A missing model key shows on the project with the command that stores it.

`loom-code app [<bundle.yaml> --workspace <git worktree>] [--loom <loom checkout>]` (no bundle: the saved projects) builds `dist/gui-experimental.cjs`
when stale (`bun run build:gui`, the fork's own `gui()` vite plugin) and starts the fork's desktop app
(`packages/desktop`, `bun run dev`) with this package listed as a plugin of the desktop's own server
(`OPENCODE_CONFIG_CONTENT`, merged over the person's config, never written). The package exposes only
`./gui-experimental`: no server entry reaches the desktop's server.

- `gui/main.ts` (Electron main) starts `python -m loom.api` for the bundle in its own process group (a free port, never
  8000, `LOOM_CODE_WATCH=1`, `loom-code` on PATH), issues its own human token, follows `WS /stream`, and serves state and
  actions to the windows over the `loom-code` Ipc (`gui/contract.ts`). Loom's store is created without a model cycle.
- A run's `watch.txt` and `task.txt` (written by `loom-code run` in its run dir) become a `Server` of OpenCode's own
  session view, so a run opens in the app's chat with its composer steering and interrupting it.
- `gui/renderer.tsx`, `gui/chat.tsx`, `gui/settings.tsx`: every task is a chat (a server per run; held calls, status and a header mark in the chat), `/task`, and a Loom page in Settings.
- Environment: `LOOM_CODE_BUNDLE`, `LOOM_CODE_WORKSPACE`, `LOOM_REPO`, `LOOM_CODE_STATE` (default `~/.loom-code`: log and PATH dir).
