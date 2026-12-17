// The real fork, driven end to end against a fake model and a fake Loom: no network, no real model.
// The OS sandbox is replaced by an identity wrapSpawn here (sandbox-exec cannot nest in a sandboxed
// test runner); the wrapping itself is tested in plugin.test.ts and test/sandbox.test.ts.
import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { main } from "../src/cli"
import { RunError, runTask, type RunOptions } from "../src/run"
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
  const opts: RunOptions = {
    irPath,
    task: "do the thing",
    workspace: worktree(),
    runDir: join(dir, "run"),
    forkConfig: { model: "custom/fake", ...model.config },
    forkOptions: { models: { fetch: false } },
    plugin: { wrapSpawn: (c) => c, shipIntervalMs: 50, escalationTimeoutMs: 500 },
    env: { LOOM_TEST_TOKEN: "t" },
  }
  return { model, opts, dir }
}
const outbox = (runDir: string) => readFileSync(join(runDir, "outbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))

test("a run answers, reports usage in Loom's keys, and ships its outbox", async () => {
  const { model, opts } = await setup([{ tool: "read", input: { path: "a.txt" } }, { text: "all done" }])
  try {
    const r = await runTask(opts)
    expect(r.session).toMatch(/^ses_/)
    expect(r.message).toBe("all done")
    expect(Object.keys(r.usage).sort()).toEqual(["input_tokens", "output_tokens", "total_tokens"])
    expect(r.usage.total_tokens).toBeGreaterThan(0)
    const lines = outbox(opts.runDir)
    expect(lines.map((l) => l.key.split(":").at(-1))).toEqual(["before", "after"])
    expect(lines[0]).toMatchObject({ tool: "read", verdict: { verdict: "auto" } })
    expect(loom.observationRecords.map((r) => r.key)).toEqual(lines.map((l) => l.key)) // flushed at the end
  } finally {
    model.stop()
  }
}, 60_000)

test("a denied tool call is refused: the tool never runs, and the refusal is recorded", async () => {
  const { model, opts } = await setup([{ tool: "read", input: { path: "a.txt" } }, { text: "ok" }], {
    tools: { read: [{ when: "true", then: "deny", reason: "reads are closed" }] },
  })
  try {
    const r = await runTask(opts)
    expect(r.message).toBe("ok")
    const lines = outbox(opts.runDir)
    expect(lines[0]).toMatchObject({ verdict: { verdict: "deny", reason: "reads are closed" } })
    expect(lines[1]).toMatchObject({ outcome: { status: "refused" } })
    // The model was told, so it can answer: the second request carries the refusal as the tool result.
    expect(JSON.stringify(model.requests.at(-1))).toMatch(/reads are closed/)
  } finally {
    model.stop()
  }
}, 60_000)

test("a spent budget refuses the model call and the run fails with the reason", async () => {
  const { model, opts } = await setup([{ text: "never" }], { budget: { max_calls: 0, max_tokens: null } })
  try {
    await expect(runTask(opts)).rejects.toThrow(/budget spent/)
    expect(model.requests.filter((r) => r.tools)).toHaveLength(0) // nothing was sent
  } finally {
    model.stop()
  }
}, 60_000)

test("the CLI prints one JSON line: exit 0 with the result, exit 1 with {error, session}", async () => {
  const { model, opts } = await setup([{ text: "cli ok" }])
  const logs: string[] = []
  const real = console.log
  console.log = (s: string) => void logs.push(s)
  try {
    const argv = ["run", "--ir", opts.irPath, "--task", "t", "--workspace", opts.workspace, "--run-dir", opts.runDir]
    expect(await main(argv, { forkConfig: opts.forkConfig, forkOptions: opts.forkOptions, plugin: opts.plugin, env: opts.env })).toBe(0)
    expect(logs).toHaveLength(1)
    expect(JSON.parse(logs[0]!)).toMatchObject({ message: "cli ok", usage: { total_tokens: expect.any(Number) } })

    logs.length = 0
    expect(await main(argv, { forkConfig: opts.forkConfig, forkOptions: opts.forkOptions, plugin: { ...opts.plugin, escalationTimeoutMs: 1 }, env: opts.env, irPath: join(opts.runDir, "missing.json") })).toBe(1)
    expect(JSON.parse(logs[0]!)).toMatchObject({ error: expect.stringMatching(/cannot read IR/), session: null })

    logs.length = 0
    expect(await main(["run", "--task", "t"])).toBe(1)
    expect(JSON.parse(logs[0]!).error).toMatch(/missing --ir/)
  } finally {
    console.log = real
    model.stop()
  }
}, 60_000)

test("a workspace that is not a git worktree is refused", async () => {
  const { model, opts } = await setup([])
  try {
    const plain = tmp("not-git-")
    mkdirSync(join(plain, "sub"))
    await expect(runTask({ ...opts, workspace: plain })).rejects.toBeInstanceOf(RunError)
    await expect(runTask({ ...opts, workspace: join(opts.workspace, "..", "nope") })).rejects.toThrow(/does not exist/)
    // A subdirectory of a worktree is not the worktree.
    mkdirSync(join(opts.workspace, "sub"))
    await expect(runTask({ ...opts, workspace: join(opts.workspace, "sub") })).rejects.toThrow(/not the root of a git worktree/)
  } finally {
    model.stop()
  }
})

const worker = { description: "does the work", tools: {}, background: true, ttl_seconds: null, max_depth: 0, approval: null, instructions: ["CHILD-RULE: answer in one word."] }

test("a declared child runs as a background subagent: depth 1, its instructions in its prompt, report_to_parent reaches the parent", async () => {
  const isChild = (b: any) => JSON.stringify(b.messages).includes("You are a subagent spawned")
  const seen = (b: any, s: string) => JSON.stringify(b.messages).includes(s)
  const { model, opts } = await setup(
    (b, n) => {
      if (isChild(b)) {
        if (!seen(b, "delivered to the parent")) return { tool: "report_to_parent", input: { message: "found-it-early" } }
        return { text: "child finished", delayMs: 300 }
      }
      if (seen(b, "child finished")) return { text: "parent done" }
      if (seen(b, "working in the background")) return { text: "launched" }
      return { tool: "subagent", input: { agent: "worker", description: "do it", prompt: "do the thing" } }
    },
    { children: { max_depth: 1, max_children: 1, agents: { worker } }, tools: { read: [] } },
  )
  try {
    const r = await runTask(opts)
    // The run waited for the child: the parent's last word came after the child's completion notice woke it.
    expect(r.message).toBe("parent done")
    const reqs = model.requests
    const childReqs = reqs.filter((b) => b.tools && JSON.stringify(b.messages).includes("You are a subagent spawned"))
    expect(childReqs.length).toBeGreaterThan(0)
    // Its instructions reached its prompt (system message), and the parent's own prompt has none of them.
    expect(JSON.stringify(childReqs[0].messages)).toMatch(/CHILD-RULE: answer in one word/)
    expect(JSON.stringify(reqs.find((b) => b.tools && !JSON.stringify(b.messages).includes("You are a subagent spawned")).messages)).not.toMatch(/CHILD-RULE/)
    // The child's calls are recorded at depth 1 under its alias; the parent's spawn at depth 0.
    const lines = outbox(opts.runDir).filter((l) => l.key.endsWith(":before"))
    const report = lines.find((l) => l.tool === "report_to_parent")!
    expect(report).toMatchObject({ agent: { name: "worker", depth: 1 }, verdict: { verdict: "auto" }, input: { message: "found-it-early" } })
    expect(lines.find((l) => l.tool === "subagent")).toMatchObject({ agent: { depth: 0 }, input: { agent: "worker" } })
    // The report reached the parent session before the child finished.
    const parentSawReport = reqs.some((b) => b.tools && !JSON.stringify(b.messages).includes("You are a subagent spawned") && JSON.stringify(b.messages).includes("found-it-early"))
    expect(parentSawReport).toBe(true)
  } finally {
    model.stop()
  }
}, 60_000)

test("a child past its ttl is cancelled on the real fork: the run does not wait for its slow model call", async () => {
  const isChild = (b: any) => JSON.stringify(b.messages).includes("You are a subagent spawned")
  const { model, opts } = await setup(
    (b) => {
      if (isChild(b)) return { text: "too late", delayMs: 4000 }
      return JSON.stringify(b.messages).includes("working in the background") ? { text: "parent done" } : { tool: "subagent", input: { agent: "worker", description: "slow", prompt: "go" } }
    },
    { children: { max_depth: 1, max_children: 1, agents: { worker: { ...worker, ttl_seconds: 1 } } } },
  )
  try {
    const started = Date.now()
    await runTask({ ...opts, plugin: { ...opts.plugin, ttlUnitMs: 50 } })
    expect(Date.now() - started).toBeLessThan(3500)
    expect(outbox(opts.runDir).find((l) => l.key.endsWith(":ttl"))).toMatchObject({ outcome: { status: "cancelled" } })
  } finally {
    model.stop()
  }
}, 60_000)

test("the run does not end while a background child works after the root went idle: every child call lands, the parent's follow-up turn ends the run", async () => {
  const isChild = (b: any) => JSON.stringify(b.messages).includes("You are a subagent spawned")
  const seen = (b: any, s: string) => JSON.stringify(b.messages).includes(s)
  const { model, opts } = await setup(
    (b) => {
      if (isChild(b)) {
        const reads = (JSON.stringify(b.messages).match(/"role":"tool"/g) ?? []).length
        if (reads < 3) return { tool: "read", input: { path: "a.txt" }, delayMs: 400 }
        return { text: "child-final-text", delayMs: 400 }
      }
      if (seen(b, "child-final-text")) return { text: "parent done" }
      if (seen(b, "working in the background")) return { text: "the subagent is working on it" }
      return { tool: "subagent", input: { agent: "worker", description: "do it", prompt: "read a.txt thrice" } }
    },
    { children: { max_depth: 1, max_children: 1, agents: { worker } } },
  )
  try {
    const r = await runTask(opts)
    expect(r.message).toBe("parent done")
    const reads = outbox(opts.runDir).filter((l) => l.tool === "read" && l.key.endsWith(":after"))
    expect(reads).toHaveLength(3)
  } finally {
    model.stop()
  }
}, 60_000)

test("the run's own guard holds the end when the idle hook is off: root idle with a live child waits for the child and the parent's follow-up", async () => {
  const isChild = (b: any) => JSON.stringify(b.messages).includes("You are a subagent spawned")
  const seen = (b: any, s: string) => JSON.stringify(b.messages).includes(s)
  const { model, opts } = await setup(
    (b) => {
      if (isChild(b)) {
        const tools = (JSON.stringify(b.messages).match(/"role":"tool"/g) ?? []).length
        return tools < 3 ? { tool: "read", input: { path: "a.txt" }, delayMs: 400 } : { text: "child-final-text", delayMs: 400 }
      }
      if (seen(b, "child-final-text")) return { text: "parent done" }
      if (seen(b, "working in the background")) return { text: "the subagent is working on it" }
      return { tool: "subagent", input: { agent: "worker", description: "do it", prompt: "read a.txt thrice" } }
    },
    { children: { max_depth: 1, max_children: 1, agents: { worker } } },
  )
  try {
    // No hook: only run.ts keeps the run open. The fork delivers the child's final text to the parent itself
    // (no report_to_parent was called) and wakes it; the parent's answer to it is the run's result.
    const r = await runTask({ ...opts, plugin: { ...opts.plugin, holdIdle: false } })
    expect(r.message).toBe("parent done")
    expect(outbox(opts.runDir).filter((l) => l.tool === "read" && l.key.endsWith(":after"))).toHaveLength(3)
  } finally {
    model.stop()
  }
}, 60_000)

test("a child waiting on an escalation keeps the run alive until it is released, then its edit runs", async () => {
  const isChild = (b: any) => JSON.stringify(b.messages).includes("You are a subagent spawned")
  const seen = (b: any, s: string) => JSON.stringify(b.messages).includes(s)
  const { model, opts } = await setup(
    (b) => {
      if (isChild(b)) {
        if (seen(b, "edited")) return { text: "child-final-text" }
        return { tool: "edit", input: { path: "a.txt", oldString: "hello", newString: "edited" } }
      }
      if (seen(b, "child-final-text")) return { text: "parent done" }
      if (seen(b, "working in the background")) return { text: "the subagent is working on it" }
      return { tool: "subagent", input: { agent: "worker", description: "edit", prompt: "edit a.txt" } }
    },
    { children: { max_depth: 1, max_children: 1, agents: { worker: { ...worker, tools: { edit: [{ when: "true", then: "human", reason: "edits need release" }] } } } } },
  )
  loom.escalationStatus = "pending"
  // Loom announces the release on its stream; the run does not poll.
  const release = setInterval(() => {
    const id = [...loom.escalations.keys()][0]
    if (id) loom.release(id, "approved")
  }, 500)
  try {
    const r = await runTask({ ...opts, plugin: { ...opts.plugin, escalationTimeoutMs: 20_000 } })
    expect(r.message).toBe("parent done")
    expect(readFileSync(join(opts.workspace, "a.txt"), "utf8")).toContain("edited")
    const lines = outbox(opts.runDir)
    expect(lines.find((l) => l.tool === "edit" && l.key.endsWith(":before"))).toMatchObject({ verdict: { verdict: "human", released: "approved" } })
    expect(lines.find((l) => l.tool === "edit" && l.key.endsWith(":after"))).toMatchObject({ outcome: { status: "completed" } })
  } finally {
    clearInterval(release)
    loom.escalations.clear()
    loom.escalationStatus = "pending"
    model.stop()
  }
}, 60_000)

test("a child blocked on a held call survives Loom going down and back, a viewer opened on the live run, and the release made after", async () => {
  const isChild = (b: any) => JSON.stringify(b.messages).includes("You are a subagent spawned")
  const seen = (b: any, s: string) => JSON.stringify(b.messages).includes(s)
  const { model, opts } = await setup(
    (b) => {
      if (isChild(b)) {
        if (seen(b, "edited")) return { text: "child-final-text" }
        return { tool: "edit", input: { path: "a.txt", oldString: "hello", newString: "edited" } }
      }
      if (seen(b, "child-final-text")) return { text: "parent done" }
      if (seen(b, "working in the background")) return { text: "the subagent is working on it" }
      return { tool: "subagent", input: { agent: "worker", description: "edit", prompt: "edit a.txt" } }
    },
    { children: { max_depth: 1, max_children: 1, agents: { worker: { ...worker, tools: { edit: [{ when: "true", then: "human", reason: "edits need release" }] } } } } },
  )
  loom.escalationStatus = "pending"
  let viewerOut = ""
  let viewerExit: number | "serving" = "serving"
  let isUp = false
  const done = runTask({ ...opts, watch: 0, plugin: { ...opts.plugin, escalationTimeoutMs: 30_000, idlePollMs: 25 } })
  try {
    const until = async (f: () => boolean) => {
      for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(25)
      expect(f()).toBe(true)
    }
    await until(() => loom.escalations.size > 0) // the child's edit is parked
    loom.down()
    // The app finds a run it lost track of and opens a viewer on its dir (a process of its own, as the app's pool does):
    // that must not resume the run's held turns, so it refuses the live run.
    const viewer = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "view", opts.runDir], { stdout: "pipe", stderr: "ignore" })
    const exited = await Promise.race([viewer.exited, Bun.sleep(15_000).then(() => "serving" as const)])
    viewerOut = await new Response(viewer.stdout).text().catch(() => "")
    if (exited === "serving") viewer.kill()
    viewerExit = exited
    await Bun.sleep(1500) // past the root's idle settle: a run that wrongly ended would be over by now
    expect(await Promise.race([done.then(() => "ended", () => "ended"), Bun.sleep(100).then(() => "running")])).toBe("running")
    loom.up()
    isUp = true
    await until(() => loom.connected() > 0)
    await Bun.sleep(200)
    loom.release([...loom.escalations.keys()][0]!, "approved")
    const r = await done
    expect(r.message).toBe("parent done")
    expect(readFileSync(join(opts.workspace, "a.txt"), "utf8")).toContain("edited")
    expect(viewerExit).toBe(1)
    expect(viewerOut).toContain("live run")
  } finally {
    if (!isUp) loom.up()
    loom.escalations.clear()
    loom.escalationStatus = "pending"
    model.stop()
  }
}, 60_000)

// A governed run edits the workspace and stages nothing: the user's real index stays theirs.
function committedRepo(linked: boolean): string {
  const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { stdout: "pipe", stderr: "pipe" })
  const main = tmp("loom-ws-")
  git(main, "init", "-q")
  writeFileSync(join(main, "a.txt"), "hello\n")
  git(main, "add", "a.txt")
  git(main, "commit", "-qm", "init")
  if (!linked) return main
  const wt = join(tmp("loom-wt-"), "wt")
  expect(git(main, "worktree", "add", "-q", wt).exitCode).toBe(0)
  return wt
}
for (const linked of [false, true]) {
  test(`a run's edit is not staged in the real index (${linked ? "linked worktree" : "plain repo"})`, async () => {
    const { model, opts } = await setup((body: any) =>
      JSON.stringify(body).includes("edited") ? { text: "done" } : { tool: "edit", input: { path: "a.txt", oldString: "hello", newString: "edited" } },
    )
    opts.workspace = committedRepo(linked)
    try {
      await runTask(opts)
      expect(readFileSync(join(opts.workspace, "a.txt"), "utf8")).toContain("edited")
      const g = (...a: string[]) => Bun.spawnSync(["git", "-C", opts.workspace, ...a], { stdout: "pipe" }).stdout.toString()
      expect(g("status", "--short")).toBe(" M a.txt\n")
      expect(g("diff", "--cached")).toBe("")
    } finally {
      model.stop()
    }
  }, 60_000)
}

test("LOOM_MODEL_KEY becomes the provider's credential and leaves every environment", async () => {
  const { model, opts } = await setup([{ tool: "shell", input: { command: "env" } }, { text: "fine" }])
  const env: Record<string, string | undefined> = { LOOM_TEST_TOKEN: "t", LOOM_MODEL_KEY: "loom-held-key" }
  process.env.LOOM_MODEL_KEY = "loom-held-key"
  try {
    await runTask({ ...opts, env, forkConfig: { model: "custom/fake", ...model.configWith({ apiKey: undefined }) } })
    expect(model.auths.length).toBeGreaterThan(0)
    expect(new Set(model.auths)).toEqual(new Set(["Bearer loom-held-key"]))
    expect(env.LOOM_MODEL_KEY).toBeUndefined()
    expect(process.env.LOOM_MODEL_KEY).toBeUndefined()
    expect(JSON.stringify(model.requests)).not.toContain("loom-held-key") // the shell's env output never held it
  } finally {
    model.stop()
  }
}, 60_000)
