// The built `./gui-experimental` bundle loads in a window, which has no `process`: the main entry reads the
// environment only when main runs. Without that, the window drops the whole add-on (no panel, no run servers).
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runInNewContext } from "node:vm"

const root = join(import.meta.dir, "..")

test("the GUI bundle loads where process is undefined", async () => {
  const built = Bun.spawnSync(["bun", "script/build-gui.ts"], { cwd: root, stderr: "pipe" })
  expect(built.exitCode).toBe(0)
  const code = readFileSync(join(root, "dist/gui-experimental.cjs"), "utf8")
  const stub: any = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : stub), apply: () => stub })
  const module = { exports: {} as Record<string, unknown> }
  const sandbox = { module, exports: module.exports, require: () => stub, Symbol, Object }
  expect(() => runInNewContext(code, sandbox)).not.toThrow()
  expect(module.exports.default).toBeDefined()
})
