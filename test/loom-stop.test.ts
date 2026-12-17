// A Loom's stop() waits for its group to drain (graceful shutdown): a newer Loom may have taken the pid file by then.
import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startLoom } from "../src/app/loom"
import { tmp } from "./fixtures"

/** A stand-in for `python -m loom.api ... --port N`: answers /health, and on SIGTERM drains for 600 ms before exiting. */
function fakeLoom(dir: string): string[] {
  const script = join(dir, "fake-loom.ts")
  writeFileSync(
    script,
    `const port = Number(process.argv[process.argv.indexOf("--port") + 1])
Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({ status: "ok" }) })
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 600))
`,
  )
  return ["bun", script]
}
const opts = (cwd: string, python: string[]) => ({ bundle: "b.yaml", workspace: cwd, loomRepo: cwd, cwd, logPath: join(cwd, "loom.log"), root: cwd, python })

test("stop() removes the pid file only while it still holds this Loom's pid", async () => {
  const cwd = tmp("loom-stop-")
  const pidFile = join(cwd, ".loom", "loom.pid")
  const loom = await startLoom(opts(cwd, fakeLoom(cwd)))
  expect(readFileSync(pidFile, "utf8")).toBe(String(loom.pid))
  const stopping = loom.stop() // draining: its group is still up
  writeFileSync(pidFile, "424242") // the new Loom writes its own pid meanwhile
  await stopping
  expect(readFileSync(pidFile, "utf8")).toBe("424242")

  const again = await startLoom(opts(cwd, fakeLoom(cwd)))
  expect(readFileSync(pidFile, "utf8")).toBe(String(again.pid))
  await again.stop()
  expect(() => readFileSync(pidFile, "utf8")).toThrow() // its own file goes
}, 30_000)
