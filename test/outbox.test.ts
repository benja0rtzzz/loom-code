import { afterAll, expect, test } from "bun:test"
import { LoomClient } from "../src/loom-client"
import { Outbox, Shipper } from "../src/outbox"
import { FakeLoom } from "./fake-loom"
import { makeIR, tmp } from "./fixtures"

const loom = new FakeLoom()
afterAll(() => loom.stop())

test("outbox lines written while Loom was down are shipped, each once, after it returns", async () => {
  const dir = tmp("loom-outbox-")
  const client = new LoomClient(makeIR(loom.url).loom, fetch, { LOOM_TEST_TOKEN: "t" })
  const outbox = new Outbox(dir)
  const shipper = new Shipper(dir, (r) => client.observations("outbox", r))
  const rec = (key: string) => ({ key, type: "tool_call" as const, at: "2026-01-01T00:00:00Z", tool: "read" })
  outbox.append(rec("a"))
  expect(await shipper.flush()).toBe(true)
  loom.down()
  outbox.append(rec("b"))
  expect(await shipper.flush()).toBe(false) // a failed post is a retry later, never a throw
  shipper.start(20)
  await Bun.sleep(100)
  outbox.append(rec("c"))
  loom.up()
  const t = Date.now()
  while (loom.observationRecords.length < 3 && Date.now() - t < 3000) await Bun.sleep(10)
  expect(loom.observationRecords.map((r) => r.key)).toEqual(["a", "b", "c"])
  expect(await shipper.stop()).toBe(true)
  outbox.close()
})
