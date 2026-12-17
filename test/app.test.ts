// The Loom Code app: pure logic as unit tests, and the main entry through its Ipc against a real `python -m loom.api`
// (start, token, health, tasks, a lease and its run files, a held call released, stop, no orphan process).
import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { LoomCode } from "../gui/contract"
import { mainSetup } from "../gui/main"
import { appPlan, desktopServerConfig, guiStale, prepareBin, root } from "../src/launcher"
import { deriveTasks } from "../src/app/tasks"
import { awaitFile, parseWatch } from "../src/app/watchfile"
import { tmp } from "./fixtures"

const LOOM = process.env.LOOM_REPO ?? ""

test("task state: queued, running, done, matched by text oldest first", () => {
  const rec = (id: string, task: string, at: string) => ({ id, task, at })
  const tasks = deriveTasks(
    [rec("a", "one", "1"), rec("b", "two", "2"), rec("c", "two", "3"), rec("d", "three", "4")],
    [{ task: "one", outcome: "success", session: "s1", leaseId: "L1", usage: { total_tokens: 9 } }, { task: "two", outcome: "failure", session: null, leaseId: "L2", usage: null, error: "boom" }],
    [{ leaseId: "L3", task: "three", session: "s3", live: true }, { leaseId: "L4", task: "reworded", session: null, live: true }, { leaseId: "L0", task: "two", session: null, live: false }],
  )
  expect(tasks.map((t) => [t.text, t.state, t.outcome])).toEqual([
    ["one", "done", "success"],
    ["two", "done", "failure"],
    ["two", "queued", undefined],
    ["three", "running", undefined],
    ["reworded", "running", undefined],
  ])
  expect(tasks[0]!.usage).toEqual({ total_tokens: 9 })
})

test("watch.txt parses the attach line loom-code writes", () => {
  expect(parseWatch("watch: OPENCODE_SERVER_PASSWORD=abc123 opencode --server http://127.0.0.1:5555 --session ses_1\n")).toEqual({ password: "abc123", url: "http://127.0.0.1:5555", session: "ses_1" })
  expect(parseWatch("nothing")).toBeNull()
})

test("awaitFile resolves when the file appears in a directory made later, and null on abort", async () => {
  const dir = tmp("loom-await-")
  const file = join(dir, "runs", "x", "watch.txt")
  const p = awaitFile(file, new AbortController().signal)
  await new Promise((r) => setTimeout(r, 50))
  mkdirSync(join(dir, "runs", "x"), { recursive: true })
  await new Promise((r) => setTimeout(r, 50))
  writeFileSync(file, "hello")
  expect(await p).toBe("hello")
  const ac = new AbortController()
  const q = awaitFile(join(dir, "never"), ac.signal)
  ac.abort()
  expect(await q).toBeNull()
})

test("the launcher lists loom-code as a plugin of the desktop's server and sets the app's environment", () => {
  expect(JSON.parse(desktopServerConfig("/pkg"))).toEqual({ plugin: ["/pkg"] })
  const plan = appPlan({ bundle: "b.yaml", workspace: "/w", loomRepo: "/l" }, { fork: "/fork", state: "/st", base: { PATH: "/usr/bin" } })
  expect(plan.cwd).toBe("/fork/packages/desktop")
  expect(plan.cmd).toEqual(["bun", "run", "dev"])
  expect(plan.env.LOOM_REPO).toBe("/l")
  expect(plan.env.LOOM_CODE_BIN).toBe("/st/bin")
  expect(plan.env.LOOM_CODE_WORKSPACE).toBe("/w")
  expect(plan.env.OPENCODE_CONFIG_CONTENT).toContain("plugin")
  const bin = prepareBin(tmp("loom-bin-"))
  expect(Bun.spawnSync(["test", "-e", join(bin, "loom-code")]).exitCode).toBe(0)
  expect(typeof guiStale(root)).toBe("boolean")
})

const BUNDLE = `name: app-test
schema_version: v1
goal: {objectives: {idle: "m.tasks <= m.ran"}}
measures:
  tasks: {aggregation: count, filter: "type == 'task'", default: 0}
  ran: {aggregation: count, filter: "type == 'action' && fields.method == 'code'", default: 0}
behavior: {directive: "Hand the oldest unnamed task to your coder with code."}
adapters:
  - {name: inbox, trigger: {mode: push}, normalize: {mode: passthrough, type_from: "$.kind"}}
  - {name: outbox, trigger: {mode: push}, ingest: {on_conflict: ignore}, normalize: {mode: passthrough, type_from: "$.type", identity: {strategy: natural_key, key: ["$.key"]}}}
capabilities:
  - method: code
    risk: mutating
    approval: auto
    workspace: true
    params_schema: {type: object, properties: {task: {type: string}}, required: [task], additionalProperties: false}
    handler: loom.delegated.run:code
    tools: {shell: [{when: "matches(input.command, 'rm')", then: human, reason: "held"}]}
secrets: {namespaces: [x]}
inference: {provider: openrouter, model: m, structured_output: prompt_fallback, secret_ref: "vault://x/key"}
`

/** The slice of the host's MainContext the entry reads: storage, cleanup, and `provide`, which hands the test the Ipc. */
function fakeCtx() {
  const store = new Map<string, unknown>()
  let impl: any = null
  const cleanups: (() => unknown)[] = []
  const ctx = {
    storage: { store: (key: string, o: { initial: unknown }) => ({ get value() { return store.has(key) ? store.get(key) : o.initial }, set: (v: unknown) => void store.set(key, v) }) },
    onCleanup: (f: () => unknown) => void cleanups.push(f),
    provide: (_t: unknown, i: unknown) => ((impl = i), { changed() {}, emit() {}, dispose() {} }),
  }
  return { ctx, impl: () => impl, cleanups, store }
}
async function until<T>(f: () => T | undefined | false, ms = 90000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = f()
    if (v) return v
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 100))
  }
}
const py = (cwd: string, code: string) => Bun.spawnSync(["uv", "run", "--offline", "--project", LOOM, "python", "-c", code], { cwd, stdout: "pipe", stderr: "pipe" })

test.skipIf(!LOOM)("the main entry starts Loom, serves its state over the Ipc, shows a run, releases a held call and leaves no process", async () => {
  const dir = tmp("loom-app-")
  mkdirSync(join(dir, "loom"))
  const bundle = join(dir, "loom/bundle.yaml")
  writeFileSync(bundle, BUNDLE)
  const ws = join(dir, "ws")
  Bun.spawnSync(["git", "init", "-q", ws])
  const { ctx, impl, cleanups, store } = fakeCtx()
  mainSetup({ LOOM_CODE_BUNDLE: bundle, LOOM_CODE_WORKSPACE: ws, LOOM_REPO: LOOM, LOOM_CODE_STATE: join(dir, "state"), LOOM_CODE_ROOT: root })(ctx as never)
  const ipc = impl()
  // the launcher's project is added by main; its root is the folder holding loom/, so its store is <dir>/.loom
  const st = () => ipc.state(1).projects[0] ?? { status: "starting", tasks: [], held: [], runs: [], busy: false }
  const project = (await until(() => ipc.state(1).projects[0]?.id)) as string
  expect(LoomCode.id).toBe("loom-code")
  await until(() => st().status !== "starting")
  expect(st().reason).toBeUndefined()
  expect(st().status).toBe("ready")
  // the bundle's model key is not in this project's own .loom/secrets: the notice carries the one-time command
  expect(st().secret).toEqual({ ref: "vault://x/key", command: expect.stringContaining(`cd ${dir} && uv run --project`) })
  const def: any = await ipc.definition({ project })
  expect(def.name).toBe("app-test")
  expect(await ipc.readBundle({ project })).toBe(BUNDLE)
  // a bad bundle is refused with Loom's own message and the file is kept
  const bad = await ipc.writeBundle({ project, text: "name: x\nnope: [" })
  expect(bad.ok).toBe(false)
  expect(bad.message.length).toBeGreaterThan(0)
  expect(await ipc.readBundle({ project })).toBe(BUNDLE)
  // a task lands as a record Loom stores and shows queued (the cycle that follows fails without a model key and says so)
  await ipc.run({ project, text: "write the thing" })
  await until(() => st().tasks.some((t: any) => t.text === "write the thing" && t.state === "queued"))
  await until(() => !st().busy)
  // add only queues: no cycle turns
  await ipc.add({ project, text: "only queued" })
  await until(() => st().tasks.some((t: any) => t.text === "only queued" && t.state === "queued"))
  expect(st().busy).toBe(false)
  // a queued task is dropped by one record; the queue forgets it
  const only = st().tasks.find((t: any) => t.text === "only queued")
  await ipc.drop({ project, key: only.key })
  await until(() => !st().tasks.some((t: any) => t.text === "only queued"))
  // a lease is a run: Loom's stream says so; its run dir (from the lease view) holds watch.txt and task.txt
  const lease = py(dir, `from datetime import timedelta; from loom.delegated.leases import LeaseStore; print(LeaseStore(${JSON.stringify(join(dir, ".loom/data/app-test.sqlite3"))}).issue_lease("code", timedelta(hours=1)).id)`)
  expect(lease.exitCode).toBe(0)
  const leaseId = lease.stdout.toString().trim()
  await until(() => st().runs.some((r: any) => r.leaseId === leaseId && r.live))
  const runDir = join(dir, ".loom/data/runs/app-test", leaseId)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, "task.txt"), "write the thing")
  writeFileSync(join(runDir, "watch.txt"), "watch: OPENCODE_SERVER_PASSWORD=pw opencode --server http://127.0.0.1:1 --session ses_x\n")
  const run = await until(() => st().runs.find((r: any) => r.leaseId === leaseId && r.ready))
  expect(run).toMatchObject({ url: "http://127.0.0.1:1", password: "pw", session: "ses_x", name: "write the thing" })
  expect(st().tasks.find((t: any) => t.text === "write the thing").state).toBe("running")
  // a held call (an escalation of the run) shows tool, input, agent and reason, and is rejected through Loom
  const port = /Uvicorn running on http:\/\/127\.0\.0\.1:(\d+)/.exec(readFileSync(join(dir, `state/loom-${project}.log`), "utf8"))![1]
  expect(port).not.toBe("8000")
  const token = String(store.get(`token:${project}`))
  const esc = await fetch(`http://127.0.0.1:${port}/delegated/escalations`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ lease_id: leaseId, tool: "shell", input: { command: "rm x" }, agent: { name: "build", depth: 0 }, verdict: "human", reason: "held", key: "k1" }),
  })
  expect(esc.status).toBe(202)
  const held = await until(() => st().held[0])
  expect(held).toMatchObject({ tool: "shell", agent: "build", reason: "held" })
  expect(JSON.parse(held.inputJson)).toEqual({ command: "rm x" })
  // the ledger shows the call as held and waiting, filed under its run
  expect((await ipc.ledger({ project, leaseId }))[0]).toMatchObject({ tool: "shell", verdict: "held", release: { status: "pending" } })
  await ipc.reject({ project, id: held.id })
  await until(() => st().held.length === 0)
  // stop: the whole process group goes (nothing answers on its port any more)
  expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true)
  for (const c of cleanups) await c()
  const answers = async () => fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false)
  expect(await answers()).toBe(false)
}, 240000)

test.skipIf(!LOOM)("a run live before the app boots is recovered from its run dir; a revoked one is not", async () => {
  const dir = tmp("loom-app-")
  mkdirSync(join(dir, "loom"))
  const bundle = join(dir, "loom/bundle.yaml")
  writeFileSync(bundle, BUNDLE)
  const ws = join(dir, "ws")
  Bun.spawnSync(["git", "init", "-q", ws])
  // two leases exist (one revoked) with run dirs before any app is started: no stream event will ever name them
  expect(Bun.spawnSync(["uv", "run", "--offline", "--project", LOOM, "python", join(root, "src/app/loom_facts.py"), "ensure-store", bundle], { cwd: dir }).exitCode).toBe(0)
  const made = py(dir, `from datetime import timedelta; from loom.delegated.leases import LeaseStore; s = LeaseStore(${JSON.stringify(join(dir, ".loom/data/app-test.sqlite3"))}); a = s.issue_lease("code", timedelta(hours=1)).id; b = s.issue_lease("code", timedelta(hours=1)).id; s.revoke(b); print(a, b)`)
  expect(made.exitCode).toBe(0)
  const [live, dead] = made.stdout.toString().trim().split(" ")
  for (const [id, task] of [[live, "still going"], [dead, "ended one"]]) {
    const d = join(dir, ".loom/data/runs/app-test", id)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, "task.txt"), task)
    writeFileSync(join(d, "watch.txt"), "watch: OPENCODE_SERVER_PASSWORD=pw opencode --server http://127.0.0.1:1 --session ses_x\n")
  }
  const { ctx, impl, cleanups } = fakeCtx()
  mainSetup({ LOOM_CODE_BUNDLE: bundle, LOOM_CODE_WORKSPACE: ws, LOOM_REPO: LOOM, LOOM_CODE_STATE: join(dir, "state"), LOOM_CODE_ROOT: root })(ctx as never)
  const ipc = impl()
  const st = () => ipc.state(1).projects[0] ?? { status: "starting", tasks: [], held: [], runs: [], busy: false }
  await until(() => st().status === "ready")
  const run = await until(() => st().runs.find((r: any) => r.leaseId === live && r.ready))
  expect(run).toMatchObject({ live: true, name: "still going" })
  expect(st().runs.some((r: any) => r.leaseId === dead)).toBe(false)
  for (const c of cleanups) await c()
}, 240000)
