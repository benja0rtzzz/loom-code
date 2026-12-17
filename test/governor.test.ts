import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { Governor } from "../src/governor"
import { LoomClient } from "../src/loom-client"
import { FakeLoom } from "./fake-loom"
import { makeIR } from "./fixtures"

const loom = new FakeLoom()
const made: Governor[] = []
afterEach(() => {
  for (const g of made.splice(0)) g.close()
})
afterAll(() => loom.stop())
beforeEach(() => {
  loom.requests = []
  loom.lease = { epoch: 1, expires_at: "2099-01-01T00:00:00Z", revoked: false }
  loom.leaseStatus = 200
  loom.escalationStatus = "pending"
  loom.leaseReading = "live"
  loom.streamDown = false
  loom.streamRefuse = false
})

const rules = {
  shell: [
    { when: 'matches(input.command, "^rm ")', then: "deny" as const, reason: "no rm" },
    { when: 'matches(input.command, "^git push")', then: "human" as const, reason: "pushes need a person" },
    { when: 'matches(input.command, "^git commit")', then: "parent" as const, reason: "commits need the parent" },
  ],
}
const agent = { name: "build", depth: 0 }
const fast = { escalationTimeoutMs: 400, streamWaitMs: 300, backoffMs: 10, maxBackoffMs: 40 }
function gov(over: Record<string, unknown> = {}, opts: Record<string, unknown> = {}) {
  const ir = makeIR(loom.url, { tools: rules, ...over })
  const client = new LoomClient(ir.loom, fetch, { LOOM_TEST_TOKEN: "s3cret" })
  const g = new Governor(ir, client, { workspace: "/w", ...fast, ...opts })
  made.push(g)
  return g
}
const until = async (f: () => boolean, ms = 2000) => {
  const t = Date.now()
  while (!f() && Date.now() - t < ms) await Bun.sleep(5)
  expect(f()).toBe(true)
}
const gets = (prefix: string) => loom.count("GET", prefix)

test("auto runs, deny refuses with the rule's reason, and the token goes by subprotocol and header", async () => {
  const g = gov()
  expect(await g.decide("shell", { command: "ls" }, agent, "k1")).toMatchObject({ run: true })
  expect(await g.decide("shell", { command: "rm -rf x" }, agent, "k2")).toMatchObject({ run: false, verdict: { verdict: "deny", reason: "no rm" } })
  expect(loom.requests.find((r) => r.method === "GET")!.auth).toBe("Bearer s3cret")
  expect(loom.streamProtocols.at(-1)).toEqual(["loom.bearer", "s3cret"])
})

test("N tool calls cost one lease GET, no status polls and one connection", async () => {
  const g = gov()
  for (let i = 0; i < 12; i++) await g.decide("shell", { command: "ls" }, agent, `k${i}`)
  expect(gets("/delegated/leases/")).toBe(1)
  expect(gets("/delegated/escalations/")).toBe(0)
  expect(loom.count("WS", "/stream")).toBe(1)
})

test("a revoked lease denies", async () => {
  loom.lease.revoked = true
  expect(await gov().decide("shell", { command: "ls" }, agent, "k")).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
})

test("a lease event with revoked true denies the next call, without a GET", async () => {
  const g = gov()
  expect(await g.decide("shell", { command: "ls" }, agent, "a")).toMatchObject({ run: true })
  loom.setLease({ revoked: true })
  await Bun.sleep(30)
  expect(await g.decide("shell", { command: "ls" }, agent, "b")).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
  expect(gets("/delegated/leases/")).toBe(1)
})

test("a lease event for another lease is ignored", async () => {
  const g = gov()
  await g.decide("shell", { command: "ls" }, agent, "a")
  loom.push("lease", { lease_id: "other", epoch: 1, expires_at: "2099-01-01T00:00:00Z", revoked: true, cycle: "c" })
  loom.push("observation", { revoked: true })
  await Bun.sleep(30)
  expect(await g.decide("shell", { command: "ls" }, agent, "b")).toMatchObject({ run: true })
})

test("a stale lease (expired at Loom) denies, and expiry is computed locally", async () => {
  loom.lease.expires_at = "2000-01-01T00:00:00Z"
  expect(await gov().decide("shell", { command: "ls" }, agent, "k")).toMatchObject({ run: false, verdict: { reason: "lease expired" } })
  const soon = new Date(Date.now() + 80).toISOString()
  loom.lease.expires_at = soon
  loom.requests = []
  const g = gov()
  expect(await g.decide("shell", { command: "ls" }, agent, "a")).toMatchObject({ run: true })
  await Bun.sleep(100)
  expect(await g.decide("shell", { command: "ls" }, agent, "b")).toMatchObject({ run: false, verdict: { reason: "lease expired" } })
  expect(gets("/delegated/leases/")).toBe(1)
})

test("a newer epoch at Loom denies", async () => {
  loom.lease.epoch = 2
  expect(await gov().decide("shell", { command: "ls" }, agent, "k")).toMatchObject({ run: false, verdict: { verdict: "deny", reason: "epoch revoked" } })
})

test("an unreadable lease denies (fail closed)", async () => {
  loom.leaseStatus = 503
  const d = await gov().decide("shell", { command: "ls" }, agent, "k")
  expect(d.run).toBe(false)
  expect(d.verdict.reason).toMatch(/lease unreadable/)
})

test("a human verdict escalates, and a gate approved event releases it", async () => {
  const g = gov()
  setTimeout(() => loom.release("prop-s:c1", "approved"), 60)
  const d = await g.decide("shell", { command: "git push" }, agent, "s:c1")
  expect(d).toMatchObject({ run: true, released: "approved" })
  expect(gets("/delegated/escalations/")).toBe(1)
  expect(loom.escalations.get("prop-s:c1")).toEqual({
    lease_id: "lease-1",
    tool: "shell",
    input: { command: "git push" },
    agent,
    verdict: "human",
    reason: "pushes need a person",
    key: "s:c1",
  })
})

test("a decision made before the event could arrive is caught by the one status read", async () => {
  loom.escalationStatus = "approved"
  expect(await gov().decide("shell", { command: "git push" }, agent, "s:early")).toMatchObject({ run: true, released: "approved" })
  expect(gets("/delegated/escalations/")).toBe(1)
})

test("a parent verdict escalates, and a gate failed/rejected event refuses", async () => {
  const g = gov()
  setTimeout(() => loom.release("prop-s:c2", "rejected"), 60)
  const d = await g.decide("shell", { command: "git commit -m x" }, agent, "s:c2")
  expect(d).toMatchObject({ run: false, released: "rejected" })
  expect((loom.escalations.get("prop-s:c2") as { verdict: string }).verdict).toBe("parent")
})

test("a gate event for another proposal, or another stage, does not release", async () => {
  const g = gov()
  setTimeout(() => {
    loom.release("prop-other", "approved")
    loom.push("gate", { proposal_id: "prop-s:c5", checkpoint_stage: "validated", outcome: "ok" })
  }, 40)
  expect(await g.decide("shell", { command: "git push" }, agent, "s:c5")).toMatchObject({ run: false, released: "timeout" })
})

test("an escalation nobody releases times out and refuses", async () => {
  const d = await gov().decide("shell", { command: "git push" }, agent, "s:c3")
  expect(d).toMatchObject({ run: false, released: "timeout" })
})

test("an escalation that cannot be posted refuses", async () => {
  const g = gov()
  ;(g as unknown as { loom: { escalate: () => Promise<string> } }).loom.escalate = async () => {
    throw new Error("down")
  }
  expect(await g.decide("shell", { command: "git push" }, agent, "k")).toMatchObject({ run: false, released: "unreachable" })
})

test("a lease revoked while waiting for a release refuses", async () => {
  const g = gov()
  setTimeout(() => loom.setLease({ revoked: true }), 40)
  expect(await g.decide("shell", { command: "git push" }, agent, "s:c4")).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
})

test("disconnect then reconnect: the lease and each pending escalation are re-read once", async () => {
  const g = gov({}, { escalationTimeoutMs: 3000 })
  await g.decide("shell", { command: "ls" }, agent, "warm")
  const parked = g.decide("shell", { command: "git push" }, agent, "s:rc")
  await until(() => gets("/delegated/escalations/") === 1)
  loom.dropStreams()
  loom.escalationStatus = "approved" // decided while the stream was down
  await until(() => gets("/delegated/escalations/") === 2)
  expect(await parked).toMatchObject({ run: true, released: "approved" })
  expect(gets("/delegated/leases/")).toBe(2)
  expect(loom.count("WS", "/stream")).toBe(2)
})

test("a lease revoked while the stream was down is caught on reconnect", async () => {
  const g = gov()
  await g.decide("shell", { command: "ls" }, agent, "a")
  loom.streamDown = true
  loom.dropStreams()
  loom.lease.revoked = true
  await Bun.sleep(30)
  loom.streamDown = false
  await until(() => gets("/delegated/leases/") === 2)
  expect(await g.decide("shell", { command: "ls" }, agent, "b")).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
})

test("a stream that stays down past the wait denies; a call during a short outage waits and runs", async () => {
  const g = gov()
  await g.decide("shell", { command: "ls" }, agent, "a")
  loom.streamDown = true
  loom.dropStreams()
  await Bun.sleep(20)
  const t = Date.now()
  expect(await g.decide("shell", { command: "ls" }, agent, "b")).toMatchObject({ run: false, verdict: { reason: "Loom stream unavailable" } })
  expect(Date.now() - t).toBeGreaterThanOrEqual(250)
  const brief = g.decide("shell", { command: "ls" }, agent, "c")
  setTimeout(() => (loom.streamDown = false), 60)
  expect(await brief).toMatchObject({ run: true })
})

test("close 1008 means the token is gone: everything denies as a revoked lease", async () => {
  loom.streamRefuse = true
  const g = gov()
  expect(await g.decide("shell", { command: "ls" }, agent, "a")).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
  loom.streamRefuse = false
  await Bun.sleep(80)
  expect(await g.decide("shell", { command: "ls" }, agent, "b")).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
  expect(loom.count("WS", "/stream")).toBe(1)
})

test("close 1008 mid-run releases a parked escalation as a denial", async () => {
  const g = gov({}, { escalationTimeoutMs: 3000 })
  const parked = g.decide("shell", { command: "git push" }, agent, "s:gone")
  await until(() => loom.escalations.has("prop-s:gone"))
  ;(g as unknown as { stream: { o: { onUnauthorized: () => void } } }).stream.o.onUnauthorized()
  expect(await parked).toMatchObject({ run: false, verdict: { reason: "lease revoked" } })
})

// ADR 0016: a run outlives its Loom; a restarted Loom answers on the same URL.
test("a held call released while Loom was down is honoured once it is back", async () => {
  const g = gov({}, { escalationTimeoutMs: 3000 })
  await g.decide("shell", { command: "ls" }, agent, "warm")
  const parked = g.decide("shell", { command: "git push" }, agent, "s:down")
  await until(() => loom.escalations.has("prop-s:down"))
  loom.down()
  loom.escalationStatus = "approved" // released while nobody could hear it
  await Bun.sleep(150)
  loom.up()
  expect(await parked).toMatchObject({ run: true, released: "approved" })
})

test("an escalation posted while Loom is down is retried until it answers, not denied", async () => {
  const g = gov({}, { escalationTimeoutMs: 3000 })
  await g.decide("shell", { command: "ls" }, agent, "warm")
  loom.down()
  const parked = g.decide("shell", { command: "git push" }, agent, "s:post")
  await Bun.sleep(150)
  loom.escalationStatus = "approved"
  loom.up()
  expect(await parked).toMatchObject({ run: true, released: "approved" })
  expect(loom.escalations.has("prop-s:post")).toBe(true)
})

test("an escalation that never reaches Loom within the budget still refuses", async () => {
  const g = gov({}, { escalationTimeoutMs: 200 })
  await g.decide("shell", { command: "ls" }, agent, "warm")
  loom.down()
  try {
    expect(await g.decide("shell", { command: "git push" }, agent, "s:never")).toMatchObject({ run: false, released: "unreachable" })
  } finally {
    loom.up()
  }
})
