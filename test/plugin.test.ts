import { afterAll, beforeEach, expect, test } from "bun:test"
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PluginContext } from "../src/fork"
import { createLoomRuntime, shellQuote, usageOf } from "../src/plugin"
import { Shipper } from "../src/outbox"
import { BoundedSet } from "../src/bounded"
import { loadIR } from "../src/ir"
import { FakeLoom } from "./fake-loom"
import { makeIR, tmp } from "./fixtures"

const loom = new FakeLoom()
afterAll(() => loom.stop())
beforeEach(() => {
  loom.requests = []
  loom.lease = { epoch: 1, expires_at: "2099-01-01T00:00:00Z", revoked: false }
  loom.leaseStatus = 200
  loom.escalationStatus = "pending"
  loom.observationKeys.clear()
  loom.observationRecords = []
  loom.observationsFail = false
})

// A stand-in for the fork's plugin context that keeps the registered hooks, so a test calls them as the fork does.
async function boot(ir = makeIR(loom.url), extra: Record<string, unknown> = {}) {
  const runDir = tmp()
  const hooks: Record<string, (e: any) => unknown> = {}
  const reg = (prefix: string) => async (name: string, cb: (e: any) => unknown) => void (hooks[`${prefix}.${name}`] = cb)
  let tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const sessions: Record<string, { parentID?: string; time?: { busy?: number; idle?: number }; tokens?: typeof tokens }> = {}
  const synthetic: { sessionID: string; text: string }[] = []
  const interrupted: string[] = []
  const agents: Record<string, any> = { build: { mode: "primary", permissions: [] } }
  const tools: Record<string, any> = {}
  const ctx = {
    agent: { transform: async (cb: (e: unknown) => void) => cb({ list: () => Object.keys(agents).map((id) => ({ id })), update: (id: string, fn: (a: unknown) => void) => fn((agents[id] ??= { mode: "primary", permissions: [] })) }) },
    permission: { hook: reg("permission") },
    tool: { hook: reg("tool"), transform: async (cb: (e: unknown) => void) => cb({ add: (t: { name: string }) => void (tools[t.name] = t) }) },
    session: {
      hook: reg("session"),
      get: async ({ sessionID }: { sessionID: string }) => ({ ...(sessions[sessionID] ?? {}), tokens: sessions[sessionID]?.tokens ?? tokens }),
      synthetic: async (m: { sessionID: string; text: string }) => void synthetic.push(m),
      interrupt: async ({ sessionID }: { sessionID: string }) => void interrupted.push(sessionID),
    },
    shell: { hook: reg("shell") },
  } as unknown as PluginContext
  const wrapped: string[][] = []
  const wrapOpts: unknown[] = []
  const rt = createLoomRuntime({
    ir,
    workspace: "/w",
    runDir,
    env: { LOOM_TEST_TOKEN: "t" },
   
    escalationTimeoutMs: 100,
    shipIntervalMs: 3_600_000,
    wrapSpawn: (c, _w, o) => (wrapped.push(c), wrapOpts.push(o), ["/usr/bin/sandbox-exec", "-p", "P", ...c]),
    ...extra,
  })
  const cleanup = (await rt.plugin.setup(ctx)) as () => Promise<void>
  const lines = () => readFileSync(join(runDir, "outbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
  return { rt, hooks, runDir, lines, cleanup, wrapped, wrapOpts, sessions, synthetic, interrupted, agents, tools, setTokens: (t: typeof tokens) => (tokens = t) }
}
const call = (tool: string, input: unknown, id = "c1") => ({ tool, input, sessionID: "ses1", agent: "build", id })
const rules = { shell: [{ when: 'matches(input.command, "^rm ")', then: "deny" as const, reason: "no rm" }, { when: 'matches(input.command, "^git push")', then: "human" as const, reason: "needs a person" }] }

test("permission evaluate: allow stays allow, ask becomes deny, a bad lease denies even an allow", async () => {
  const { hooks, cleanup } = await boot()
  const ev = (effect: string) => ({ sessionID: "ses1", action: "shell", resources: ["ls"], effect }) as { effect: string; message?: string }
  const a = ev("allow")
  await hooks["permission.evaluate"]!(a)
  expect(a.effect).toBe("allow")
  const k = ev("ask")
  await hooks["permission.evaluate"]!(k)
  expect(k.effect).toBe("deny")
  expect(k.message).toMatch(/never prompts/)
  loom.setLease({ revoked: true })
  await Bun.sleep(40)
  const b = ev("allow")
  await hooks["permission.evaluate"]!(b)
  expect(b.effect).toBe("deny")
  await cleanup()
})

test("execute.before: auto passes, deny throws with the reason, both leave an outbox before-line first", async () => {
  const { hooks, lines, cleanup } = await boot(makeIR(loom.url, { tools: rules }))
  await hooks["tool.execute.before"]!(call("shell", { command: "ls" }, "ok"))
  // Written before the tool would run: the hook has returned, the tool has not started, and the line is on disk.
  expect(lines().map((l) => l.key)).toEqual(["ses1:ok:before"])
  expect(lines()[0]).toMatchObject({ type: "tool_call", tool: "shell", input: { command: "ls" }, verdict: { verdict: "auto" } })
  expect(lines()[0].at).toMatch(/Z$/)
  await expect(hooks["tool.execute.before"]!(call("shell", { command: "rm -rf /" }, "bad"))).rejects.toThrow(/no rm/)
  const keys = lines().map((l) => l.key)
  expect(keys).toEqual(["ses1:ok:before", "ses1:bad:before", "ses1:bad:after"])
  await hooks["tool.execute.after"]!({ ...call("shell", { command: "ls" }, "ok"), status: "completed" })
  await hooks["tool.execute.after"]!({ ...call("shell", { command: "rm" }, "bad"), status: "error", error: { message: "x" } })
  expect(lines().filter((l) => l.key === "ses1:bad:after")).toHaveLength(1) // a refusal's after-line is written once
  expect(lines().at(-1)).toMatchObject({ key: "ses1:ok:after", outcome: { status: "completed" } })
  await cleanup()
})

test("execute.before: a stale lease and an older epoch refuse the call", async () => {
  const { hooks, cleanup } = await boot()
  await hooks["tool.execute.before"]!(call("read", {}, "warm"))
  loom.setLease({ epoch: 2 })
  await Bun.sleep(40)
  await expect(hooks["tool.execute.before"]!(call("read", {}))).rejects.toThrow(/epoch revoked/)
  loom.setLease({ epoch: 1, expires_at: "2000-01-01T00:00:00Z" })
  await Bun.sleep(40)
  await expect(hooks["tool.execute.before"]!(call("read", {}, "c2"))).rejects.toThrow(/lease expired/)
  await cleanup()
})

test("execute.before: escalation approved runs, rejected refuses, silence times out", async () => {
  const { hooks, cleanup } = await boot(makeIR(loom.url, { tools: rules }))
  loom.escalationStatus = "approved"
  await hooks["tool.execute.before"]!(call("shell", { command: "git push" }, "a"))
  expect(loom.escalations.has("prop-ses1:a")).toBe(true)
  loom.escalationStatus = "rejected"
  await expect(hooks["tool.execute.before"]!(call("shell", { command: "git push" }, "b"))).rejects.toThrow(/rejected by Loom/)
  loom.escalationStatus = "pending"
  await expect(hooks["tool.execute.before"]!(call("shell", { command: "git push" }, "c"))).rejects.toThrow(/timeout/)
  await cleanup()
})

test("a subagent session's depth is its parent's plus one", async () => {
  const ir = makeIR(loom.url, { tools: { read: [{ when: "agent.depth > 0", then: "deny", reason: "children do not read" }] } })
  const { hooks, sessions, cleanup } = await boot(ir)
  sessions["child"] = { parentID: "ses1" }
  await hooks["tool.execute.before"]!(call("read", {}, "r1"))
  await expect(hooks["tool.execute.before"]!({ ...call("read", {}, "r2"), sessionID: "child" })).rejects.toThrow(/children do not read/)
  await cleanup()
})

test("model.request: refused when max_calls or max_tokens is spent, and when the lease is gone", async () => {
  const calls = await boot(makeIR(loom.url, { budget: { max_calls: 2, max_tokens: null } }))
  const req = () => ({ sessionID: "ses1", kind: "primary" }) as { refuse?: { reason: string } }
  const [a, b, c] = [req(), req(), req()]
  for (const e of [a, b, c]) await calls.hooks["session.model.request"]!(e)
  expect([a.refuse, b.refuse]).toEqual([undefined, undefined])
  expect(c.refuse?.reason).toMatch(/max_calls 2/)
  await calls.cleanup()

  const tokens = await boot(makeIR(loom.url, { budget: { max_calls: null, max_tokens: 100 } }))
  tokens.setTokens({ input: 40, output: 10, reasoning: 0, cache: { read: 0, write: 0 } })
  const under = req()
  await tokens.hooks["session.model.request"]!(under)
  expect(under.refuse).toBeUndefined()
  tokens.setTokens({ input: 80, output: 30, reasoning: 0, cache: { read: 0, write: 0 } })
  const over = req()
  await tokens.hooks["session.model.request"]!(over)
  expect(over.refuse?.reason).toMatch(/max_tokens 100/)
  await tokens.cleanup()

  const gone = await boot()
  await gone.hooks["tool.execute.before"]!(call("read", {}, "warm"))
  loom.setLease({ revoked: true })
  await Bun.sleep(40)
  const e = req()
  await gone.hooks["session.model.request"]!(e)
  expect(e.refuse?.reason).toMatch(/lease revoked/)
  await gone.cleanup()
})

test("shell create.before runs the command under the sandbox with TMPDIR inside the run dir", async () => {
  const { hooks, wrapped, runDir, cleanup } = await boot()
  const e = { command: "echo 'hi'", cwd: "/w", timeout: 0, shell: "/bin/zsh", env: {} as Record<string, string | undefined> }
  await hooks["shell.create.before"]!(e)
  expect(wrapped[0]).toEqual(["/bin/zsh", "+o", "nomatch", "-c", "echo 'hi'"])
  expect(e.shell).toBe("/bin/sh")
  expect(e.command.startsWith("'/usr/bin/sandbox-exec' '-p' 'P' '/bin/zsh'")).toBe(true)
  expect(e.env.TMPDIR).toBe(join(runDir, "tmp"))
  // The quoted command round-trips through sh.
  const out = Bun.spawnSync(["/bin/sh", "-c", ["printf", "%s", "a'b c"].map(shellQuote).join(" ")]).stdout.toString()
  expect(out).toBe("a'b c")
  await cleanup()
})

test("usage maps tokens to Loom's keys", () => {
  expect(usageOf({ input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 3 } })).toEqual({ input_tokens: 15, output_tokens: 5, total_tokens: 20 })
})

test("the shipper posts unshipped lines, retries after a failure, and a replay is idempotent", async () => {
  const { rt, hooks, runDir, cleanup } = await boot()
  await hooks["tool.execute.before"]!(call("read", {}, "x1"))
  await hooks["tool.execute.after"]!({ ...call("read", {}), id: "x1", status: "completed" })
  loom.observationsFail = true
  expect(await rt.shipper.flush()).toBe(false)
  expect(rt.shipper.shippedOffset()).toBe(0)
  loom.observationsFail = false
  expect(await rt.shipper.flush()).toBe(true)
  expect(loom.observationRecords.map((r) => r.key)).toEqual(["ses1:x1:before", "ses1:x1:after"])
  const post = loom.requests.filter((r) => r.path === "/observations").at(-1)!.body as { adapter: string }
  expect(post.adapter).toBe("code-outbox")
  // Replay from zero (offset file lost after a crash): Loom keeps one of each key.
  writeFileSync(join(runDir, "outbox.shipped"), "0")
  expect(await rt.shipper.flush()).toBe(true)
  expect(loom.observationRecords).toHaveLength(2)
  // A torn last line is held back until whole.
  const n = rt.shipper.shippedOffset()
  writeFileSync(join(runDir, "outbox.jsonl"), readFileSync(join(runDir, "outbox.jsonl"), "utf8") + '{"key":"ses1:x2:bef')
  const before = loom.count("POST", "/observations")
  expect(await rt.shipper.flush()).toBe(true)
  expect(loom.count("POST", "/observations")).toBe(before)
  expect(rt.shipper.shippedOffset()).toBe(n)
  await cleanup()
})

test("a fresh shipper on the same run dir resumes at the shipped offset", async () => {
  const { rt, hooks, runDir, cleanup } = await boot()
  await hooks["tool.execute.before"]!(call("read", {}, "y1"))
  await rt.shipper.flush()
  const again = new Shipper(runDir, async (records) => {
    throw new Error("nothing should be re-posted: " + records.length)
  })
  expect(await again.flush()).toBe(true)
  await cleanup()
})

// ---- children: Loom's children as the fork's background subagents ----
const child = (over: Record<string, unknown> = {}) => ({ description: "a worker", tools: {}, background: true, ttl_seconds: null, max_depth: 0, approval: null, instructions: [], ...over })
const withChildren = (agents: Record<string, unknown>, over: Record<string, unknown> = {}, ir: Record<string, unknown> = {}) =>
  makeIR(loom.url, { children: { max_depth: 1, max_children: 2, agents, ...over } as never, ...ir })
const spawn = (alias: string, id: string, session = "ses1") => ({ tool: "subagent", input: { agent: alias, description: "d", prompt: "p" }, sessionID: session, agent: "build", id })
const spawned = (alias: string, id: string, childID: string, session = "ses1") => ({ ...spawn(alias, id, session), status: "completed", result: { metadata: { sessionID: childID } } })

test("children: each alias becomes a subagent with its description and instructions; report_to_parent is hidden from the rest", async () => {
  const { agents, tools, cleanup } = await boot(withChildren({ worker: child({ description: "does work", instructions: ["Be brief.", "No emoji."] }), bare: child() }))
  expect(agents.worker).toMatchObject({ mode: "subagent", description: "does work", instructions: "Be brief.\n\nNo emoji." })
  expect(agents.bare.instructions).toBeUndefined()
  expect(agents.build.permissions).toContainEqual({ action: "report_to_parent", resource: "*", effect: "deny" })
  expect(agents.worker.permissions.some((p: { action: string }) => p.action === "report_to_parent")).toBe(false)
  expect(tools.report_to_parent.name).toBe("report_to_parent")
  await cleanup()
})

test("children: an undeclared alias is denied; a declared one passes", async () => {
  const { hooks, lines, cleanup } = await boot(withChildren({ worker: child() }))
  await hooks["tool.execute.before"]!(spawn("worker", "s1"))
  await expect(hooks["tool.execute.before"]!(spawn("ghost", "s2"))).rejects.toThrow(/not declared/)
  expect(lines().find((l) => l.key === "ses1:s2:before")).toMatchObject({ verdict: { verdict: "deny" } })
  await cleanup()
})

test("children: a child's calls carry its alias and depth 1, and its own rules apply on top of the parent's", async () => {
  const ir = withChildren(
    { worker: child({ tools: { shell: [{ when: 'matches(input.command, "^git ")', then: "deny", reason: "child: no git" }] } }) },
    {},
    { tools: { read: [{ when: "agent.depth > 0", then: "deny", reason: "parent: children do not read" }] } },
  )
  const { hooks, sessions, lines, cleanup } = await boot(ir)
  sessions.kid = { parentID: "ses1" }
  const asChild = (tool: string, input: unknown, id: string) => ({ tool, input, sessionID: "kid", agent: "worker", id })
  await expect(hooks["tool.execute.before"]!(asChild("read", {}, "k1"))).rejects.toThrow(/children do not read/)
  await expect(hooks["tool.execute.before"]!(asChild("shell", { command: "git push" }, "k2"))).rejects.toThrow(/child: no git/)
  await hooks["tool.execute.before"]!(asChild("shell", { command: "ls" }, "k3"))
  await hooks["tool.execute.before"]!(call("shell", { command: "git status" }, "r1")) // the root is not bound by the child's table
  expect(lines().filter((l) => l.key.endsWith(":before")).map((l) => l.verdict.verdict)).toEqual(["deny", "deny", "auto", "auto"])
  await cleanup()
})

test("children: past max_children live spawns the spawn is denied, and a finished child frees its slot", async () => {
  const { hooks, sessions, lines, cleanup } = await boot(withChildren({ worker: child() }, { max_children: 2 }))
  for (const [id, kid] of [["s1", "k1"], ["s2", "k2"]] as const) {
    await hooks["tool.execute.before"]!(spawn("worker", id))
    await hooks["tool.execute.after"]!(spawned("worker", id, kid))
  }
  await expect(hooks["tool.execute.before"]!(spawn("worker", "s3"))).rejects.toThrow(/max_children/)
  expect(lines().find((l) => l.key === "ses1:s3:before")).toMatchObject({ verdict: { verdict: "deny" } })
  expect(lines().find((l) => l.key === "ses1:s3:after")).toMatchObject({ outcome: { status: "refused" } })
  // Another parent has its own count.
  await hooks["tool.execute.before"]!(spawn("worker", "o1", "other"))
  // k1 finishes (idle after its last busy): its slot is free again.
  sessions.k1 = { parentID: "ses1", time: { busy: 100, idle: 200 } }
  await hooks["tool.execute.before"]!(spawn("worker", "s4"))
  // A follow-up to an existing child is not a new spawn.
  await hooks["tool.execute.before"]!({ ...spawn("worker", "f1"), input: { agent: "worker", sessionID: "k2", prompt: "more" } })
  await cleanup()
})

test("children: two spawns in one step cannot both take the last slot", async () => {
  const { hooks, cleanup } = await boot(withChildren({ worker: child() }, { max_children: 1 }))
  const results = await Promise.allSettled([hooks["tool.execute.before"]!(spawn("worker", "a")), hooks["tool.execute.before"]!(spawn("worker", "b"))])
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"])
  await cleanup()
})

test("children: a refused spawn gives its slot back", async () => {
  const { hooks, cleanup } = await boot(withChildren({ worker: child() }, { max_children: 1 }))
  await expect(hooks["tool.execute.before"]!(spawn("ghost", "g"))).rejects.toThrow()
  await hooks["tool.execute.before"]!(spawn("worker", "w"))
  await cleanup()
})

test("children: a child with approval human escalates its spawn; rejected refuses it", async () => {
  const { hooks, cleanup } = await boot(withChildren({ worker: child({ approval: "human" }) }))
  loom.escalationStatus = "approved"
  await hooks["tool.execute.before"]!(spawn("worker", "h1"))
  const sent = loom.escalations.get("prop-ses1:h1") as { tool: string; verdict: string; input: { agent: string } }
  expect(sent).toMatchObject({ tool: "subagent", verdict: "human", input: { agent: "worker" } })
  loom.escalationStatus = "rejected"
  await expect(hooks["tool.execute.before"]!(spawn("worker", "h2"))).rejects.toThrow(/rejected by Loom/)
  await cleanup()
})

test("children: spawning past children.max_depth is denied", async () => {
  const { hooks, sessions, cleanup } = await boot(withChildren({ worker: child() }, { max_depth: 1 }))
  sessions.kid = { parentID: "ses1" }
  await expect(hooks["tool.execute.before"]!({ ...spawn("worker", "d1", "kid"), agent: "worker" })).rejects.toThrow(/max_depth/)
  await cleanup()
})

test("children: report_to_parent delivers to the parent session and is refused in a session with no parent", async () => {
  const { tools, sessions, synthetic, cleanup } = await boot(withChildren({ worker: child() }))
  sessions.kid = { parentID: "ses1" }
  const out = (await tools.report_to_parent.execute({ message: "found it" }, { sessionID: "kid", agent: "worker" })) as { content: string }
  expect(out.content).toMatch(/delivered/)
  expect(synthetic).toHaveLength(1)
  expect(synthetic[0]).toMatchObject({ sessionID: "ses1", delivery: "steer" })
  expect(synthetic[0]!.text).toMatch(/subagent worker.*\nfound it/)
  await expect(tools.report_to_parent.execute({ message: "x" }, { sessionID: "ses1", agent: "build" })).rejects.toThrow(/no parent/)
  await cleanup()
})

test("children: a child past its ttl is interrupted with its own children first, and the cancel is recorded", async () => {
  const { hooks, sessions, interrupted, lines, cleanup } = await boot(withChildren({ worker: child({ ttl_seconds: 1 }) }, { max_depth: 2 }), { ttlUnitMs: 20 })
  sessions.kid = { parentID: "ses1" }
  await hooks["tool.execute.before"]!(spawn("worker", "t1"))
  await hooks["tool.execute.after"]!(spawned("worker", "t1", "kid"))
  const grand = { ...spawn("worker", "t2", "kid"), agent: "worker" }
  await hooks["tool.execute.before"]!(grand)
  await hooks["tool.execute.after"]!({ ...grand, status: "completed", result: { metadata: { sessionID: "grand" } } })
  await Bun.sleep(150)
  expect(interrupted.slice(0, 2)).toEqual(["grand", "kid"])
  expect(lines().find((l) => l.key === "kid:ttl")).toMatchObject({ outcome: { status: "cancelled" } })
  await cleanup()
})

test("children: a ttl does not fire after cleanup, and a follow-up does not restart it", async () => {
  const { hooks, interrupted, cleanup } = await boot(withChildren({ worker: child({ ttl_seconds: 1 }) }), { ttlUnitMs: 30 })
  await hooks["tool.execute.before"]!(spawn("worker", "t1"))
  await hooks["tool.execute.after"]!(spawned("worker", "t1", "kid"))
  await cleanup()
  await Bun.sleep(80)
  expect(interrupted).toEqual([])
})

test("children: an unknown child field is refused at IR load; background=false at load and at runtime creation", async () => {
  {
    const path = join(tmp(), "ir.json")
    const stale = JSON.parse(JSON.stringify(withChildren({ w: child() })))
    stale.children.agents.w.nonesuch = true
    writeFileSync(path, JSON.stringify(stale))
    await expect(loadIR(path)).rejects.toThrow(/children\.agents\.w\.nonesuch: no such field/)
  }
  for (const [bad, field] of [[{ background: false }, "background"]] as const) {
    const ir = withChildren({ w: child(bad) })
    expect(() => createLoomRuntime({ ir, workspace: "/w", runDir: tmp() })).toThrow(new RegExp(`"w".*${field}`))
    const path = join(tmp(), "ir.json")
    writeFileSync(path, JSON.stringify(ir))
    await expect(loadIR(path)).rejects.toThrow(new RegExp(`"w".*${field}`))
  }
})

test("children: the parent's idle waits for a live child, and does not let a lease read error end the wait", async () => {
  const { hooks, sessions, cleanup } = await boot(withChildren({ worker: child() }), { idlePollMs: 5 })
  await hooks["tool.execute.before"]!(spawn("worker", "i1"))
  await hooks["tool.execute.after"]!(spawned("worker", "i1", "kid"))
  let done = false
  const idle = Promise.resolve(hooks["session.experimental.idle"]!({ sessionID: "ses1" })).then(() => (done = true))
  await Bun.sleep(40)
  expect(done).toBe(false)
  sessions.kid = { parentID: "ses1", time: { busy: 1, idle: 2 } }
  await idle
  expect(done).toBe(true)
  // A lease Loom cannot read does not end the wait: the child's own model calls are what it stops.
  await hooks["tool.execute.before"]!(spawn("worker", "i2"))
  await hooks["tool.execute.after"]!(spawned("worker", "i2", "kid2"))
  sessions.kid2 = { parentID: "ses1" }
  loom.leaseStatus = 500
  let again = false
  const held = Promise.resolve(hooks["session.experimental.idle"]!({ sessionID: "ses1" })).then(() => (again = true))
  await Bun.sleep(60)
  expect(again).toBe(false)
  loom.leaseStatus = 200
  sessions.kid2 = { parentID: "ses1", time: { busy: 1, idle: 2 } }
  await held
  await cleanup()
})

test("a call parked in Loom's release door keeps the run alive whatever the child bookkeeping says, until it is released", async () => {
  const { rt, hooks, cleanup } = await boot(makeIR(loom.url, { tools: rules }), { escalationTimeoutMs: 20_000 })
  expect(await rt.liveChildren("ses1")).toBe(false)
  loom.escalations.clear()
  const parked = hooks["tool.execute.before"]!(call("shell", { command: "git push" }, "h1"))
  for (let i = 0; i < 200 && loom.escalations.size === 0; i++) await Bun.sleep(10)
  expect(await rt.liveChildren("ses1")).toBe(true) // no child is known to the tracker here: the held call alone says so
  loom.release([...loom.escalations.keys()][0]!, "approved")
  await parked
  expect(await rt.liveChildren("ses1")).toBe(false)
  loom.escalations.clear()
  await cleanup()
})

// ---- review findings ----
test("shell env: the Loom token, provider keys and *_TOKEN/*_SECRET/*_API_KEY variables never reach the sandboxed shell", async () => {
  const { hooks, cleanup } = await boot()
  const env: Record<string, string | undefined> = {
    PATH: "/usr/bin", HOME: "/h", LOOM_TEST_TOKEN: "run-token", OPENAI_API_KEY: "k", anthropic_api_key: "k", MY_SERVICE_TOKEN: "t", DB_SECRET: "s", ACME_API_KEY: "a", AWS_SECRET_ACCESS_KEY: "x", TOKENIZER: "kept", LOOM_MODEL_KEY: "mk",
  }
  const e = { command: "env", cwd: "/w", timeout: 0, shell: "/bin/sh", env }
  await hooks["shell.create.before"]!(e)
  expect(Object.keys(e.env).sort()).toEqual(["HOME", "PATH", "TMPDIR", "TOKENIZER"])
  await cleanup()
})

test("sandbox args: only <run dir>/tmp is writable; the run dir itself (outbox, ir) is not", async () => {
  const { hooks, wrapOpts, runDir, cleanup } = await boot()
  await hooks["shell.create.before"]!({ command: "ls", cwd: "/w", timeout: 0, shell: "/bin/sh", env: {} })
  expect(wrapOpts[0]).toEqual({ extraWritable: [join(runDir, "tmp")] })
  await cleanup()
})

test("budget: max_tokens counts the whole run tree, so a child does not start from zero", async () => {
  const tok = (n: number) => ({ input: n, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
  const { hooks, sessions, cleanup } = await boot(makeIR(loom.url, { budget: { max_calls: null, max_tokens: 100 } }))
  sessions.ses1 = { tokens: tok(60) }
  sessions.kid = { parentID: "ses1", tokens: tok(0) }
  const first = { sessionID: "ses1", kind: "primary" } as { refuse?: { reason: string } }
  await hooks["session.model.request"]!(first)
  expect(first.refuse).toBeUndefined()
  sessions.kid = { parentID: "ses1", tokens: tok(60) } // alone under 100, with the parent 120
  const child = { sessionID: "kid", kind: "primary" } as { sessionID: string; refuse?: { reason: string } }
  await hooks["session.model.request"]!(child)
  expect(child.refuse?.reason).toMatch(/max_tokens 100, used 120/)
  await cleanup()
})

test("budget: max_calls counts the parent's and every child's calls together", async () => {
  const { hooks, cleanup } = await boot(makeIR(loom.url, { budget: { max_calls: 2, max_tokens: null } }))
  const ask = async (sessionID: string) => {
    const e = { sessionID, kind: "primary" } as { sessionID: string; refuse?: { reason: string } }
    await hooks["session.model.request"]!(e)
    return e.refuse
  }
  expect(await ask("ses1")).toBeUndefined()
  expect(await ask("kid")).toBeUndefined()
  expect((await ask("kid2"))?.reason).toMatch(/max_calls 2/)
  await cleanup()
})

test("execute.before: a tool named like an Object.prototype member has no rules, and a throwing verdict is still recorded and denied", async () => {
  const { hooks, lines, cleanup } = await boot(makeIR(loom.url, { tools: { shell: [{ when: "false", then: "deny", reason: "r" }] } }))
  for (const [i, tool] of ["constructor", "__proto__", "toString", "hasOwnProperty"].entries()) await hooks["tool.execute.before"]!(call(tool, {}, `p${i}`))
  expect(lines().map((l) => l.verdict.verdict)).toEqual(["auto", "auto", "auto", "auto"])
  await cleanup()

  const ir = makeIR(loom.url)
  ;(ir.tools as unknown as Record<string, unknown>).shell = 5 // makes the rule loop throw
  const bad = await boot(ir)
  await expect(bad.hooks["tool.execute.before"]!(call("shell", { command: "ls" }, "v1"))).rejects.toThrow(/verdict failed/)
  expect(bad.lines().map((l) => l.key)).toEqual(["ses1:v1:before", "ses1:v1:after"])
  expect(bad.lines()[0]).toMatchObject({ verdict: { verdict: "deny", reason: expect.stringMatching(/verdict failed/) } })
  expect(bad.lines()[1]).toMatchObject({ outcome: { status: "refused" } })
  await bad.cleanup()
})

test("execute.before: a decision that throws is recorded as a deny, never refused unrecorded", async () => {
  const { hooks, rt, lines, cleanup } = await boot()
  rt.governor.decide = async () => {
    throw new Error("boom")
  }
  await expect(hooks["tool.execute.before"]!(call("read", {}, "d1"))).rejects.toThrow(/decision failed: boom/)
  expect(lines().map((l) => l.key)).toEqual(["ses1:d1:before", "ses1:d1:after"])
  await cleanup()
})

test("file tools: a write outside the workspace is denied and recorded; reads outside and writes inside run", async () => {
  const ws = realpathSync(tmp("loom-ws-"))
  const out = realpathSync(tmp("loom-out-"))
  symlinkSync(out, join(ws, "link"))
  symlinkSync(join(out, "nothing"), join(ws, "dangling"))
  const { hooks, lines, cleanup } = await boot(makeIR(loom.url), { workspace: ws })
  let n = 0
  const run = (tool: string, input: unknown) => hooks["tool.execute.before"]!(call(tool, input, `f${n++}`))
  await run("write", { path: "inside.txt", content: "x" })
  await run("edit", { path: join(ws, "sub/new.txt"), oldString: "a", newString: "b" })
  await run("read", { path: join(out, "x") }) // reads are not vetoed
  for (const [tool, input] of [
    ["write", { path: "../escape.txt", content: "x" }],
    ["write", { path: join(out, "abs.txt"), content: "x" }],
    ["edit", { path: "link/file.txt", oldString: "a", newString: "b" }], // through a symlink
    ["write", { path: "dangling", content: "x" }], // a dangling symlink
    ["write", { path: "~/x", content: "x" }],
    ["patch", { patchText: "*** Begin Patch\n*** Add File: ok.txt\n+x\n*** Update File: a.txt\n*** Move to: ../moved.txt\n*** End Patch" }],
    ["patch", { patchText: "*** Begin Patch\n*** Delete File: " + join(out, "gone") + "\n*** End Patch" }],
    ["write", {}],
  ] as const) {
    await expect(run(tool, input)).rejects.toThrow(/outside the workspace|no path/)
  }
  await run("patch", { patchText: "*** Begin Patch\n*** Add File: a/b.txt\n+x\n*** Update File: c.txt\n*** Move to: d.txt\n*** End Patch" })
  const before = lines().filter((l) => l.key.endsWith(":before"))
  expect(before.slice(3, 11).every((l) => l.verdict.verdict === "deny")).toBe(true)
  expect(lines().filter((l) => l.outcome?.status === "refused")).toHaveLength(8)
  await cleanup()
})

test("a spawn slot is given back when recording the decision throws", async () => {
  const { hooks, rt, cleanup } = await boot(withChildren({ worker: child() }, { max_children: 1 }))
  const append = rt.outbox.append.bind(rt.outbox)
  let failing = true
  rt.outbox.append = (r) => (failing ? (failing = false, (() => { throw new Error("disk full") })()) : append(r))
  await expect(hooks["tool.execute.before"]!(spawn("worker", "x1"))).rejects.toThrow(/disk full/)
  await hooks["tool.execute.before"]!(spawn("worker", "x2")) // would be max_children if x1 leaked its slot
  await cleanup()
})

test("the shipper halts loudly on a complete corrupt line: lines before it ship, nothing spins, the error is kept", async () => {
  const { rt, hooks, runDir, cleanup } = await boot()
  await hooks["tool.execute.before"]!(call("read", {}, "g1"))
  writeFileSync(join(runDir, "outbox.jsonl"), readFileSync(join(runDir, "outbox.jsonl"), "utf8") + "{not json}\n")
  await hooks["tool.execute.before"]!(call("read", {}, "g2")) // a later good line, behind the corrupt one
  expect(await rt.shipper.flush()).toBe(false)
  expect(rt.shipper.halted).toMatch(/not valid JSON/)
  expect(loom.observationRecords.map((r) => r.key)).toEqual(["ses1:g1:before"])
  const posts = loom.count("POST", "/observations")
  expect(await rt.shipper.flush()).toBe(false) // halted: no further post, no retry
  expect(await rt.shipper.stop(3, 1)).toBe(false)
  expect(loom.count("POST", "/observations")).toBe(posts)
  await cleanup()
})

test("a BoundedSet forgets its oldest entries past the cap", () => {
  const s = new BoundedSet<string>(3)
  for (const k of ["a", "b", "c", "d"]) s.add(k)
  expect([s.has("a"), s.has("b"), s.has("d"), s.size]).toEqual([false, true, true, 3])
})
