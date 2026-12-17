// Loom projects: discovery, the saved list, one Loom per project, the missing-secret notice, the ledger and drops (no Loom needed).
import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { belongsTo, ledgerRows, proposalIdFor, releaseOf } from "../src/app/ledger"
import { createManager, type SavedProject } from "../src/app/manager"
import { discoverBundles, missingSecret, projectId, rootOfBundle, type Described } from "../src/app/projects"
import { deriveTasks, dropRecord, droppedIds } from "../src/app/tasks"
import { projectOfLease, serverKeyOf } from "../gui/view"
import { tmp } from "./fixtures"

function repo() {
  const root = tmp("loom-proj-")
  mkdirSync(join(root, "loom"))
  for (const f of ["coder.yaml", "coder-worker.yaml", "broken.yaml", "other.yaml"]) writeFileSync(join(root, "loom", f), "x")
  writeFileSync(join(root, "loom", "notes.md"), "not a bundle")
  const facts: Record<string, Described | null> = {
    [join(root, "loom/coder.yaml")]: { name: "coder", children: [join(root, "loom/coder-worker.yaml")], secret_ref: "vault://openrouter/key" },
    [join(root, "loom/coder-worker.yaml")]: { name: "worker", children: [], secret_ref: null },
    [join(root, "loom/other.yaml")]: { name: "other", children: [], secret_ref: null },
    [join(root, "loom/broken.yaml")]: null,
  }
  return { root, describe: async (file: string) => facts[file] ?? null }
}

test("discovery lists the bundles Loom accepts, children excluded and shown under their parent", async () => {
  const { root, describe } = repo()
  const found = await discoverBundles(root, describe)
  expect(found.mains.map((m) => m.name)).toEqual(["coder", "other"])
  expect(found.mains[0]!.children).toEqual([join(root, "loom/coder-worker.yaml")])
  expect(found.children.map((c) => c.name)).toEqual(["worker"])
  expect((await discoverBundles(join(root, "nothing"), describe)).mains).toEqual([])
})

test("the launcher's bundle names its project root: the folder holding loom/, else the workspace", () => {
  expect(rootOfBundle("/r/loom/coder.yaml", "/w")).toBe("/r")
  expect(rootOfBundle("/x/bundle.yaml", "/w")).toBe("/w")
})

test("a missing model secret is the project's own, with the one-time command from its root", () => {
  const miss = missingSecret("/r", "/loom repo", "vault://openrouter/key", () => false)
  expect(miss).toEqual({ ref: "vault://openrouter/key", command: "cd /r && uv run --project '/loom repo' python -m loom.secrets set vault://openrouter/key" })
  const seen: string[] = []
  expect(missingSecret("/r", "/l", "vault://openrouter/key", (f) => (seen.push(f), true))).toBeUndefined()
  expect(seen).toEqual(["/r/.loom/secrets/openrouter/key"])
  expect(missingSecret("/r", "/l", null)).toBeUndefined()
})

test("the manager keeps one Loom per project, each with cwd = the project root, and the list survives a restart", async () => {
  const a = repo()
  const b = repo()
  let saved: SavedProject[] = []
  const created: any[] = []
  const stopped: string[] = []
  const make = (describe: (f: string) => Promise<Described | null>) =>
    createManager({
      loomRepo: "/loom",
      stateDir: "/state",
      root: "/pkg",
      saved: { get: () => saved, set: (p) => (saved = p) },
      token: () => ({ get: () => "", set() {} }),
      onChange() {},
      describe,
      create: ((o: any) => (created.push(o), { state: () => ({ status: "ready" }), stop: async () => void stopped.push(o.cwd) })) as never,
    })
  const describeAny = (f: string) => (f.startsWith(a.root) ? a.describe(f) : b.describe(f))
  const m = make(describeAny)
  const ida = await m.add(a.root, join(a.root, "loom/coder.yaml"))
  const idb = await m.add(b.root, join(b.root, "loom/other.yaml"), "/work")
  expect(ida).toBe(projectId(a.root, join(a.root, "loom/coder.yaml")))
  expect(created.map((o) => [o.cwd, o.workspace, o.bundle])).toEqual([
    [a.root, a.root, join(a.root, "loom/coder.yaml")],
    [b.root, "/work", join(b.root, "loom/other.yaml")],
  ])
  expect(created[0].logPath).not.toBe(created[1].logPath)
  expect(saved.map((p) => p.id)).toEqual([ida, idb])
  expect(saved[0]!.children).toEqual([join(a.root, "loom/coder-worker.yaml")])
  await m.add(a.root, join(a.root, "loom/coder.yaml")) // once per root and bundle
  expect(saved).toHaveLength(2)
  await expect(m.add(a.root, join(a.root, "loom/broken.yaml"))).rejects.toThrow(/does not accept/)
  // a new process: the saved projects start again with no one asking
  created.length = 0
  const again = make(describeAny)
  expect(created.map((o) => o.cwd)).toEqual([a.root, b.root])
  expect(again.state().map((p) => [p.id, p.name])).toEqual([[ida, a.root.split("/").pop()!], [idb, b.root.split("/").pop()!]])
  await again.remove(ida)
  expect(stopped).toEqual([a.root])
  expect(saved.map((p) => p.id)).toEqual([idb])
})

test("server keys name a run, a queued task or a project; a lease finds its project", () => {
  expect(serverKeyOf("loom-code:project:p1", "loom-code")).toEqual({ kind: "project", project: "p1" })
  expect(serverKeyOf("loom-code:queued:p1:k9", "loom-code")).toEqual({ kind: "queued", project: "p1", key: "k9" })
  expect(serverKeyOf("loom-code:L1", "loom-code")).toEqual({ kind: "run", leaseId: "L1" })
  expect(serverKeyOf("other:L1", "loom-code")).toBeUndefined()
  const p = (id: string, leaseId: string) => ({ id, runs: [{ leaseId }], tasks: [] }) as any
  expect(projectOfLease([p("a", "L1"), p("b", "L2")], "L2")?.id).toBe("b")
})

test("a dropped task is one record by the task's observation id, and the queue no longer shows it", () => {
  const rec = { id: "obs1", task: "fix it", at: "1" }
  expect(dropRecord(rec)).toEqual({ type: "task_dropped", task: "fix it", key: "drop:obs1" })
  const dropped = droppedIds(["drop:obs1", "other"])
  const tasks = deriveTasks([rec, { id: "obs2", task: "keep", at: "2" }], [], [], dropped)
  expect(tasks.map((t) => t.text)).toEqual(["keep"])
  // a task that already ran stays visible
  expect(deriveTasks([rec], [{ task: "fix it", outcome: "success", session: null, leaseId: "L", usage: null }], [], dropped)).toHaveLength(1)
})

const call = (key: string, o: object) => ({ type: "tool_call", key, ...o }) as any
test("the ledger lists a run's calls in order with verdicts and each held call's release", () => {
  const lease = "L1"
  const held = proposalIdFor(lease, "ses:c2")
  const records = [
    call("ses:c1:before", { at: "2026-12-10T10:00:01Z", tool: "read", input: { path: "a.ts" }, agent: { name: "build" }, verdict: { verdict: "auto", reason: "no rule fires" } }),
    call("ses:c1:after", { outcome: { status: "completed" } }),
    call("ses:c2:before", { at: "2026-12-10T10:00:02Z", tool: "edit", input: { path: "Info.plist" }, verdict: { verdict: "human", reason: "signing", released: "approved" } }),
    call("ses:c3:before", { at: "2026-12-10T10:00:03Z", tool: "shell", input: { command: "git push" }, verdict: { verdict: "deny", reason: "history" } }),
    call("ses:c3:after", { outcome: { status: "refused", reason: "history" } }),
    call("ses:c4:before", { at: "2026-12-10T10:00:04Z", tool: "write", input: { path: "bundle/oka.yaml" }, verdict: { verdict: "human", reason: "bundle", released: "rejected" } }),
    call("other:c9:before", { at: "2026-12-10T10:00:05Z", tool: "read", verdict: { verdict: "auto", reason: "" } }),
    call("zzz:c8:before", { at: "2026-12-10T10:00:06Z", tool: "read", lease_id: "L1", verdict: { verdict: "auto", reason: "" } }),
  ]
  const rows = ledgerRows(records, lease, "ses", new Map([[held, { action: "approve" as const, actor: "you", at: "t" }]]))
  expect(rows.map((r) => [r.tool, r.verdict])).toEqual([["read", "allow"], ["edit", "held"], ["shell", "refuse"], ["write", "held"], ["read", "allow"]])
  expect(rows[1]!.release).toEqual({ status: "approved", actor: "you", at: "t" })
  expect(rows[3]!.release).toEqual({ status: "rejected", actor: undefined, at: undefined })
  expect(rows[0]!.outcome).toBe("completed")
  expect(belongsTo(call("x:y:before", { lease_id: "L2" }), "L1", "x")).toBe(false)
})

test("a proposal id is Loom's uuid5 of the lease and call key, and a gate event names its release", () => {
  expect(proposalIdFor("L", "k")).toBe("39bc141e-3e67-51a6-84e7-1b52a00e2e14") // python: uuid5(uuid5(NAMESPACE_URL, "loom:delegated-escalation"), "L:k")
  expect(releaseOf({ proposal_id: "p", timestamp: "t", validation_result: { released_by: { id: "you" }, release_action: "reject" } })).toEqual({ proposalId: "p", release: { action: "reject", actor: "you", at: "t" } })
  expect(releaseOf({ proposal_id: "p", validation_result: { ok: true } })).toBeUndefined()
})
