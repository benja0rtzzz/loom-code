import { expect, test } from "bun:test"
import { ChildTracker, UNREADABLE_MS } from "../src/children"
import { makeIR } from "./fixtures"

const child = { description: "d", tools: {}, background: true, ttl_seconds: null, max_depth: 0, approval: null, instructions: [] }

test("a child whose state cannot be read counts as running until the reads keep failing, then it is dropped and says why", async () => {
  let now = 0
  let broken = true
  const dropped: string[] = []
  const tracker = new ChildTracker(makeIR("http://x", { children: { max_depth: 1, max_children: 1, agents: { worker: child } } }), {
    get: async () => {
      if (broken) throw new Error("database is locked")
      return { time: { busy: 1, idle: 2 } }
    },
    interrupt: async () => {},
    now: () => now,
    onDrop: (id, why) => void dropped.push(`${id}: ${why}`),
  })
  await tracker.reserve("root", "t")
  tracker.started("root", "t", "kid", "worker")
  expect(await tracker.anyLive("root")).toBe(true) // a failed read is not "gone"
  now = UNREADABLE_MS - 1
  expect(await tracker.anyLive("root")).toBe(true)
  // a read that works again clears the clock
  broken = false
  now = UNREADABLE_MS + 5
  expect(await tracker.anyLive("root")).toBe(false) // readable, and idle
  expect(dropped).toEqual(["kid: idle"])
  await tracker.reserve("root", "u")
  tracker.started("root", "u", "kid2", "worker")
  broken = true
  now = 100_000
  expect(await tracker.anyLive("root")).toBe(true)
  now = 100_000 + UNREADABLE_MS
  expect(await tracker.anyLive("root")).toBe(false)
  expect(dropped[1]).toContain("unreadable: database is locked")
})
