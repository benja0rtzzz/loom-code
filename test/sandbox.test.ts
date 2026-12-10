import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assertSandboxAvailable, sandboxProfile, wrapSpawn } from "../src/sandbox"

const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")

// Nested sandbox-exec fails with EPERM inside another Seatbelt sandbox.
function nestedBlocked(): boolean {
  const r = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"])
  return r.exitCode !== 0 && r.stderr.toString().includes("Operation not permitted")
}
const blocked = darwin && nestedBlocked()
if (!darwin) console.warn("sandbox tests skipped: need darwin with /usr/bin/sandbox-exec")
if (blocked) {
  console.warn("sandbox tests skipped: already inside a Seatbelt sandbox (nested sandbox-exec is EPERM). Run outside it: bun test test/sandbox.test.ts")
}
const real = darwin && !blocked ? test : test.skip

const mk = () => realpathSync(mkdtempSync(join(tmpdir(), "sbx-")))

describe("sandbox", () => {
  real("write inside the workspace succeeds", () => {
    const ws = mk()
    const f = join(ws, "ok.txt")
    const r = Bun.spawnSync(wrapSpawn(["/usr/bin/touch", f], ws))
    expect(r.exitCode).toBe(0)
    expect(existsSync(f)).toBe(true)
  })

  real("write outside the workspace fails", () => {
    const ws = mk()
    const sibling = mk()
    const f = join(sibling, "no.txt")
    const r = Bun.spawnSync(wrapSpawn(["/usr/bin/touch", f], ws))
    expect(r.exitCode).not.toBe(0)
    expect(existsSync(f)).toBe(false)
  })

  test("profile for a missing workspace refuses", () => {
    expect(() => sandboxProfile(join(tmpdir(), "sbx-does-not-exist-xyz"))).toThrow(/does not exist/)
  })

  test("profile names the realpath'd workspace and run dir", () => {
    const ws = mk()
    const run = mk()
    const p = sandboxProfile(ws, { runDir: run })
    expect(p).toContain(ws)
    expect(p).toContain(run)
    expect(p).toContain("(deny file-write*)")
  })

  test("profile with only a tmp dir writable does not make its parent run dir writable", () => {
    const ws = mk()
    const run = mk()
    const tmpd = join(run, "tmp")
    mkdirSync(tmpd)
    const p = sandboxProfile(ws, { extraWritable: [tmpd] })
    expect(p).toContain(realpathSync(tmpd))
    expect(p).not.toContain(`(subpath "${run}")`)
  })

  test("missing sandbox-exec or non-darwin -> error", () => {
    expect(() => assertSandboxAvailable("/nonexistent/sandbox-exec", "darwin")).toThrow(/missing/)
    expect(() => assertSandboxAvailable("/usr/bin/sandbox-exec", "linux")).toThrow(/macOS/)
  })
})
