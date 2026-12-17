import { expect, test } from "bun:test"
import { freshNotices, noticeLine, noticeOfLease, bundleFacts, bundleName, chatEntries, groupTasks, heldFor, heldTarget, leaseOf, needsApproval, prettyJson, runHolding, runStatus, summarizeCalls, taskTitle, toolRules } from "../gui/view"

const t = (key: string, state: "queued" | "running" | "done") => ({ key, text: key, state }) as any

test("groups tasks by urgency, newest done first", () => {
  const g = groupTasks([t("a", "done"), t("b", "queued"), t("c", "running"), t("d", "done"), t("e", "queued")])
  expect(g.running.map((x) => x.key)).toEqual(["c"])
  expect(g.queued.map((x) => x.key)).toEqual(["b", "e"])
  expect(g.done.map((x) => x.key)).toEqual(["d", "a"])
})

test("summarises a task's model calls", () => {
  const calls = [
    { task: "a", cycle: "1", model: "m", inputTokens: 10, outputTokens: 2 },
    { task: "b", cycle: "1", model: "m", inputTokens: 5, outputTokens: 5 },
    { task: "a", cycle: "2", model: "m", inputTokens: 7, outputTokens: 1 },
  ]
  expect(summarizeCalls(calls, "a")).toMatchObject({ count: 2, input: 17, output: 3 })
  expect(summarizeCalls(calls, "z").count).toBe(0)
})

test("names the bundle by its file", () => {
  expect(bundleName("/x/y/oka-coder.yaml")).toBe("oka-coder")
  expect(bundleName("/x/bundle.fleet.yaml")).toBe("fleet")
})

test("pretty-prints JSON and leaves other text", () => {
  expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}')
  expect(prettyJson("not json")).toBe("not json")
})

test("reads the definition tolerantly", () => {
  expect(bundleFacts(undefined).capabilities).toEqual([])
  const f = bundleFacts({ name: "n", inference: { provider: "p", model: "m" }, capabilities: [{ method: "bash", risk: "high", approval: "human" }, 3], objectives: { g: {} } })
  expect(f).toMatchObject({ name: "n", provider: "p", model: "m", objectives: ["g"] })
  expect(f.capabilities).toEqual([{ method: "bash", risk: "high", approval: "human" }])
  expect(needsApproval("human")).toBe(true)
  expect(needsApproval("auto")).toBe(false)
})

const task = (o: object) => ({ key: "k", text: "t", state: "queued", ...o }) as any
const run = (o: object) => ({ leaseId: "L", name: "n", live: false, ready: false, ...o }) as any
const held = { id: "p", method: "code", tool: "shell", inputJson: "{}", agent: "a", reason: "r" }

test("titles a chat by its task, one short line", () => {
  expect(taskTitle("  fix\n  the   bug ")).toBe("fix the bug")
  expect(taskTitle("x".repeat(100)).length).toBe(60)
  expect(taskTitle("")).toBe("Task")
})

test("lists a chat per run, then the queued tasks; a run is reachable only while it serves", () => {
  const e = chatEntries({
    tasks: [task({ key: "a", text: "done one", state: "done", leaseId: "L1" }), task({ key: "b", text: "next" }), task({ key: "c", text: "live", state: "running", leaseId: "L2" })],
    runs: [run({ leaseId: "L2", ready: true, url: "http://x", password: "pw", live: true }), run({ leaseId: "L3", name: "orphan run", url: "http://y", ready: true })],
  })
  expect(e.map((x) => [x.id, x.kind, x.name, x.url])).toEqual([
    ["L1", "run", "done one", undefined],
    ["L2", "run", "live", "http://x"],
    ["L3", "run", "orphan run", "http://y"],
    ["queued:b", "queued", "next", undefined],
  ])
  // The queued cover's Drop button drops by this key (the entry id carries a prefix and is not the key).
  expect(e.find((x) => x.kind === "queued")?.key).toBe("b")
})

test("maps a server key to its run, never a queued entry", () => {
  expect(leaseOf("loom-code:abc", "loom-code")).toBe("abc")
  expect(leaseOf("loom-code:queued:k", "loom-code")).toBeUndefined()
  expect(leaseOf("sidecar", "loom-code")).toBeUndefined()
})

test("held calls show on live runs, and on every run when none is live", () => {
  expect(heldFor([held], [run({ leaseId: "A", live: true }), run({ leaseId: "B" })], "A")).toHaveLength(1)
  expect(heldFor([held], [run({ leaseId: "A", live: true }), run({ leaseId: "B" })], "B")).toHaveLength(0)
  expect(heldFor([held], [run({ leaseId: "A" }), run({ leaseId: "B" })], "B")).toHaveLength(1)
  expect(runHolding([held], [run({ leaseId: "A", session: "s" }), run({ leaseId: "B", live: true, session: "t" })])?.leaseId).toBe("B")
  expect(runHolding([], [run({ session: "s" })])).toBeUndefined()
  const named = { ...held, leaseId: "B" }
  expect(heldFor([named], [run({ leaseId: "A", live: true }), run({ leaseId: "B", live: true })], "A")).toHaveLength(0)
  expect(heldFor([named], [run({ leaseId: "A", live: true }), run({ leaseId: "B", live: true })], "B")).toHaveLength(1)
  expect(runHolding([named], [run({ leaseId: "A", live: true, session: "s" }), run({ leaseId: "B", session: "t" })])?.leaseId).toBe("B")
})

test("names the path a held call targets", () => {
  expect(heldTarget('{"filePath":"/a/b.ts","content":"x"}')).toBe("/a/b.ts")
  expect(heldTarget('{"command":"rm x"}')).toBe("rm x")
  expect(heldTarget('{"n":1}')).toBeUndefined()
  expect(heldTarget("nope")).toBeUndefined()
})

test("a run chat's status: running, outcome with tokens, read-only once ended", () => {
  const calls = [{ task: "t", cycle: "1", model: "m", inputTokens: 3, outputTokens: 4 }]
  expect(runStatus({ tasks: [task({ state: "running", leaseId: "L" })], runs: [run({ live: true })], calls }, "L")).toMatchObject({ state: "running", tokens: 7, readOnly: false })
  const done = runStatus({ tasks: [task({ state: "done", outcome: "failure", leaseId: "L", usage: { total_tokens: 90 }, error: "boom" })], runs: [run({ ended: true })], calls }, "L")
  expect(done).toMatchObject({ state: "failure", tokens: 90, error: "boom", readOnly: true })
  expect(runStatus({ tasks: [], runs: [], calls }, "L")).toBeUndefined()
})

test("reads the tool rules that hold calls, flow and block style", () => {
  const text = `tools: {shell: [{when: "matches(input.command, 'rm')", then: human, reason: "held"}]}
  edit:
    - when: tool == 'write'
      then: deny
      reason: no writes
    - when: "x"
      then: parent`
  expect(toolRules(text)).toEqual([
    { when: "matches(input.command, 'rm')", then: "human", reason: "held" },
    { when: "tool == 'write'", then: "deny", reason: "no writes" },
    { when: "x", then: "parent", reason: undefined },
  ])
  expect(toolRules("capabilities: []")).toEqual([])
})

test("a notice toasts once per text and again after it was cleared", () => {
  const known = new Map<string, string>()
  expect(freshNotices(known, [{ id: "p", notice: "boom" }])).toEqual(["boom"])
  expect(freshNotices(known, [{ id: "p", notice: "boom" }])).toEqual([])
  expect(freshNotices(known, [{ id: "p", notice: "other" }])).toEqual(["other"])
  expect(freshNotices(known, [{ id: "p" }])).toEqual([])
  expect(freshNotices(known, [{ id: "p", notice: "other" }])).toEqual(["other"])
})

test("a notice is one short line; the run's chat shows its project's notice", () => {
  expect(noticeLine("a\n  b ".repeat(100)).length).toBeLessThanOrEqual(140)
  expect(noticeLine("a\n b")).toBe("a b")
  const projects = [{ id: "p", notice: "bad", tasks: [{ key: "k", text: "k", state: "done", leaseId: "L" }], runs: [] }] as any
  expect(noticeOfLease(projects, "L")).toBe("bad")
  expect(noticeOfLease(projects, "nope")).toBeUndefined()
})
