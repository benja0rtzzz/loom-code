// --watch and --log against the real fork, a fake model and a fake Loom (no network, no real model).
// The OpenCode TUI itself needs a terminal and is not driven here: an SDK client (the same HTTP client the
// TUI is built on) points at the served routes instead.
import { afterAll, beforeEach, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import { main, normalizeWatch } from "../src/cli"
import { forkPath } from "../src/fork"
import { RunError, runTask, type RunOptions } from "../src/run"
import { attachLine, serveWatch, type WatchServer } from "../src/watch"
import { FakeLoom } from "./fake-loom"
import { FakeModel, type Step } from "./fake-model"
import { makeIR, tmp } from "./fixtures"

const loom = new FakeLoom()
afterAll(() => loom.stop())
beforeEach(() => {
  loom.lease = { epoch: 1, expires_at: "2099-01-01T00:00:00Z", revoked: false }
  loom.observationKeys.clear()
  loom.observationRecords = []
  loom.requests = []
})

const { OpenCode } = (await import(join(forkPath(), "packages/client/src/promise/index.ts"))) as any
const clientFor = (w: WatchServer) =>
  OpenCode.make({ baseUrl: w.url, headers: { authorization: `Basic ${Buffer.from(`opencode:${w.password}`).toString("base64")}` } })

function worktree(): string {
  const dir = tmp("loom-ws-")
  Bun.spawnSync(["git", "init", "-q", dir])
  writeFileSync(join(dir, "a.txt"), "hello\n")
  return dir
}
async function setup(script: Step[] | ((body: any, n: number) => Step), irOver: Record<string, unknown> = {}) {
  const model = new FakeModel(script)
  const dir = tmp("loom-run-")
  const irPath = join(dir, "ir.json")
  writeFileSync(irPath, JSON.stringify(makeIR(loom.url, irOver)))
  const announced: string[] = []
  const opts: RunOptions = {
    irPath,
    task: "do the thing",
    workspace: worktree(),
    runDir: join(dir, "run"),
    forkConfig: { model: "custom/fake", ...model.config },
    forkOptions: { models: { fetch: false } },
    plugin: { wrapSpawn: (c) => c, shipIntervalMs: 50, escalationTimeoutMs: 500 },
    env: { LOOM_TEST_TOKEN: "t" },
    announce: (l) => announced.push(l),
  }
  return { model, opts, dir, announced }
}
const jsonl = (path: string) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

test("--watch serves the host's routes on loopback behind a password; a client sees the session and a typed message reaches it", async () => {
  const sawUser: string[] = []
  const { model, opts, announced } = await setup((b) => {
    sawUser.push(JSON.stringify(b.messages))
    return JSON.stringify(b.messages).includes("steer-me-left") ? { text: "turned left" } : { text: "first answer", delayMs: 1500 }
  })
  const seen: any = {}
  let permissionsEverPending = 0
  try {
    const r = await runTask({
      ...opts,
      watch: 0,
      onWatch: (w, session) => {
        seen.watch = w
        seen.session = session
        seen.done = (async () => {
          const unauth = await fetch(`${w.url}/api/session/${session}`)
          seen.unauthStatus = unauth.status
          const c = clientFor(w)
          seen.info = await c.session.get({ sessionID: session })
          // The maintainer types a message in the TUI: a user message to the session while it works.
          await wait(400)
          await c.session.prompt({ sessionID: session, text: "steer-me-left" })
          try {
            for (let i = 0; i < 20; i++) {
              const pending = await c.permission.request.list()
              permissionsEverPending += ((pending as any).data ?? pending).length
              await wait(50)
            }
          } catch {} // the run ended and the server went with it
        })()
      },
    })
    await seen.done
    expect(announced).toHaveLength(1)
    expect(announced[0]).toBe(attachLine(seen.watch, seen.session))
    expect(announced[0]).toMatch(/^watch: OPENCODE_SERVER_PASSWORD=[0-9a-f]{36} opencode --server http:\/\/127\.0\.0\.1:\d+ --session ses_/)
    expect(seen.unauthStatus).toBe(401)
    expect(seen.info.id).toBe(seen.session)
    expect(r.session).toBe(seen.session)
    expect(sawUser.join("")).toContain("steer-me-left") // the typed message reached the model
    expect(r.message).toBe("turned left")
    expect(permissionsEverPending).toBe(0)
    // The server stopped with the run.
    await expect(fetch(`${seen.watch.url}/api/session/${seen.session}`)).rejects.toThrow()
  } finally {
    model.stop()
  }
}, 60_000)

test("the TUI's abort ends the run as an abort does: {error, session}, the outbox whole and shipped", async () => {
  const { model, opts } = await setup((b, n) => (n === 0 ? { tool: "read", input: { path: "a.txt" } } : { hang: true }))
  const seen: any = {}
  try {
    const run = runTask({
      ...opts,
      watch: 0,
      onWatch: (w, session) => {
        seen.stopped = (async () => {
          const c = clientFor(w)
          while (model.requests.filter((b) => b.tools).length < 2) await wait(20) // the second model call is in flight
          await c.session.interrupt({ sessionID: session })
        })()
      },
    })
    const error = await run.then(() => null, (e) => e)
    await seen.stopped
    expect(error).toBeInstanceOf(RunError)
    expect(error.session).toMatch(/^ses_/)
    expect(error.message).toMatch(/interrupt|abort|ended/i)
    const lines = jsonl(join(opts.runDir, "outbox.jsonl"))
    expect(lines.map((l) => l.key.split(":").at(-1))).toEqual(["before", "after"])
    expect(loom.observationRecords.map((r) => r.key)).toEqual(lines.map((l) => l.key))
  } finally {
    model.stop()
  }
}, 60_000)

test("no permission request ever reaches a state the served routes expose: an ask is denied by the plugin first", async () => {
  // Reading a `.env` is an OpenCode `ask` by default (fork plugin/agent.ts); Loom's rules allow reads.
  const { model, opts } = await setup([{ tool: "read", input: { path: ".env" } }, { text: "done" }], { tools: { read: [] } })
  writeFileSync(join(opts.workspace, ".env"), "X=1\n")
  let polls = 0
  let pending = 0
  const asked: string[] = []
  try {
    await runTask({
      ...opts,
      watch: 0,
      onWatch: (w) => {
        const c = clientFor(w)
        void (async () => {
          try {
            for await (const e of c.event.subscribe()) if (e.type === "permission.asked") asked.push(e.data.action)
          } catch {}
        })()
        void (async () => {
          for (;;) {
            try {
              const list = await c.permission.request.list()
              pending += ((list as any).data ?? list).length
              polls++
            } catch {
              return
            }
            await wait(10)
          }
        })()
      },
    })
    expect(polls).toBeGreaterThan(0)
    expect(pending).toBe(0)
    expect(asked).toEqual([])
    const log = jsonl(join(opts.runDir, "events.jsonl"))
    expect(log.some((l) => l.type === "permission_asked")).toBe(false)
    // The ask really happened and was denied by the plugin: the read failed, and no request ever existed to answer.
    expect(log.find((l) => l.type === "tool_result")).toMatchObject({ tool: "read", status: "failed" })
  } finally {
    model.stop()
  }
}, 60_000)

test("without --watch nothing listens and nothing is announced", async () => {
  const { model, opts, announced } = await setup([{ text: "quiet" }])
  let started = 0
  try {
    const before = Bun.serve
    ;(Bun as any).serve = (...a: any[]) => (started++, (before as any)(...a))
    try {
      await runTask({ ...opts, onWatch: () => void started++ })
    } finally {
      ;(Bun as any).serve = before
    }
    expect(started).toBe(0)
    expect(announced).toEqual([])
  } finally {
    model.stop()
  }
}, 60_000)

test("the watch server binds 127.0.0.1 only", async () => {
  const w = serveWatch(async () => new Response("ok"), 0)
  try {
    const port = new URL(w.url).port
    expect(w.url).toBe(`http://127.0.0.1:${port}`)
    const authed = { headers: { authorization: `Basic ${Buffer.from(`opencode:${w.password}`).toString("base64")}` } }
    expect(await (await fetch(w.url, authed)).text()).toBe("ok")
    expect((await fetch(w.url, { headers: { authorization: "Basic bm9wZTpub3Bl" } })).status).toBe(401)
    // a window's CORS preflight carries no credentials: it is answered (2xx), nothing else is without them
    expect((await fetch(w.url, { method: "OPTIONS" })).status).toBe(204)
    expect((await fetch(w.url)).status).toBe(401)
    const external = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)
    if (external) await expect(fetch(`http://${external.address}:${port}`, authed)).rejects.toThrow()
  } finally {
    await w.stop()
  }
})

test("events.jsonl follows the run: coalesced text, tool calls with their verdicts, results, idle", async () => {
  const { model, opts } = await setup([{ tool: "read", input: { path: "a.txt" } }, { text: "all done" }], { tools: { read: [{ when: "true", then: "deny", reason: "reads are closed" }] } })
  try {
    await runTask(opts)
    const lines = jsonl(join(opts.runDir, "events.jsonl"))
    const types = lines.map((l) => l.type)
    expect(types).toContain("session_created")
    expect(lines.find((l) => l.type === "tool_call")).toMatchObject({ tool: "read", input: { path: "a.txt" } })
    expect(lines.find((l) => l.type === "verdict")).toMatchObject({ tool: "read", verdict: { verdict: "deny", reason: "reads are closed" } })
    expect(lines.find((l) => l.type === "outcome")).toMatchObject({ outcome: { status: "refused" } })
    expect(lines.filter((l) => l.type === "text").map((l) => l.text)).toContain("all done")
    expect(lines.filter((l) => l.type === "text" && l.text === "all done")).toHaveLength(1) // one line per part, not per delta
    expect(types.filter((t) => t === "idle").at(-1)).toBe("idle")
    expect(lines.find((l) => l.type === "idle")).toMatchObject({ outcome: "succeeded" })
    const raw = readFileSync(join(opts.runDir, "events.jsonl"), "utf8")
    expect(raw).not.toContain("LOOM_TEST_TOKEN")
  } finally {
    model.stop()
  }
}, 60_000)

test("--log chooses the file; LOOM_CODE_WATCH and --watch parse as documented", async () => {
  expect(normalizeWatch(["run", "--watch", "--task", "x"], {})).toEqual(["run", "--watch=0", "--task", "x"])
  expect(normalizeWatch(["run", "--watch", "8123"], {})).toEqual(["run", "--watch=8123"])
  expect(normalizeWatch(["run"], { LOOM_CODE_WATCH: "1" })).toEqual(["run", "--watch=0"])
  expect(normalizeWatch(["run"], { LOOM_CODE_WATCH: "8124" })).toEqual(["run", "--watch=8124"])
  expect(normalizeWatch(["run"], { LOOM_CODE_WATCH: "0" })).toEqual(["run"])
  const { model, opts, dir } = await setup([{ text: "ok" }])
  try {
    const log = join(dir, "elsewhere", "my.jsonl")
    const argv = ["run", "--ir", opts.irPath, "--task", "t", "--workspace", opts.workspace, "--run-dir", opts.runDir, "--log", log]
    const out: string[] = []
    const spy = console.log
    console.log = (s: string) => void out.push(s)
    try {
      expect(await main(argv, { forkConfig: opts.forkConfig, forkOptions: opts.forkOptions, plugin: opts.plugin, env: opts.env })).toBe(0)
    } finally {
      console.log = spy
    }
    expect(JSON.parse(out[0]!).message).toBe("ok")
    expect(jsonl(log).some((l) => l.type === "text" && l.text === "ok")).toBe(true)
  } finally {
    model.stop()
  }
}, 60_000)
