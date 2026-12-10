import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { resolve } from "node:path"

// The fork is consumed from a sibling checkout (OPENCODE_FORK or ../opencode); FORK_PIN is
// the commit loom-code was built against. A different HEAD fails here until the pin is moved
// on purpose (ADR 0016 rule 10: every fork patch is listed in PATCHES.md).
const fork = resolve(process.env.OPENCODE_FORK ?? "../opencode")

test("the fork checkout, when present, is at FORK_PIN", async () => {
  const pin = (await Bun.file(new URL("../FORK_PIN", import.meta.url)).text()).trim()
  expect(pin).toMatch(/^[0-9a-f]{40}$/)
  if (!existsSync(`${fork}/.git`)) return
  const proc = Bun.spawnSync(["git", "-C", fork, "rev-parse", "HEAD"])
  expect(proc.stdout.toString().trim()).toBe(pin)
})
