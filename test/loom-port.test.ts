import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { reclaimOrphan, stablePort } from "../src/app/loom"
import { tmp } from "./fixtures"

const hold = (port: number) => new Promise<ReturnType<typeof createServer>>((res) => { const s = createServer(); s.listen(port, "127.0.0.1", () => res(s)) })

test("a project's Loom port is saved and reused while free; a taken one is replaced and logged", async () => {
  const cwd = tmp("loom-port-")
  const logs: string[] = []
  const first = await stablePort(cwd, (m) => logs.push(m))
  expect(first).not.toBe(8000)
  expect(readFileSync(join(cwd, ".loom", "port"), "utf8")).toBe(String(first))
  expect(await stablePort(cwd, (m) => logs.push(m))).toBe(first) // a restart comes back on it
  expect(logs).toEqual([])
  const taken = await hold(first)
  try {
    const next = await stablePort(cwd, (m) => logs.push(m))
    expect(next).not.toBe(first)
    expect(readFileSync(join(cwd, ".loom", "port"), "utf8")).toBe(String(next))
    expect(logs).toHaveLength(1)
  } finally {
    taken.close()
  }
  writeFileSync(join(cwd, ".loom", "port"), "8000") // 8000 stays avoided even if saved
  expect(await stablePort(cwd, () => {})).not.toBe(8000)
})

// An orphaned Loom: the app died without stop(); the pid file and the saved port identify it.
const FAKE = (body: string) => `require("http").createServer((q,r)=>{${body}}).listen(Number(process.argv[1]),"127.0.0.1")`
const fake = (port: number, body: string) => {
  const c = spawn(process.execPath, ["-e", FAKE(body), String(port)], { detached: true, stdio: "ignore" })
  return c
}
const up = async (port: number) => {
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://127.0.0.1:${port}/health`); return } catch { await new Promise((r) => setTimeout(r, 50)) }
  }
  throw new Error("fake did not start")
}
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const kids: number[] = []
afterEach(() => { for (const p of kids.splice(0)) try { process.kill(-p, "SIGKILL") } catch {} })

async function setup(body: string) {
  const cwd = tmp("loom-orphan-")
  const port = await stablePort(cwd, () => {})
  const c = fake(port, body)
  kids.push(c.pid!)
  await up(port)
  return { cwd, port, c }
}
const LOOM = `r.setHeader("content-type","application/json");r.end(JSON.stringify({status:"ok"}))`

test("an orphaned Loom (live pid, answers /health) is stopped and its port reused", async () => {
  const { cwd, port, c } = await setup(LOOM)
  writeFileSync(join(cwd, ".loom", "loom.pid"), String(c.pid))
  const logs: string[] = []
  expect(await reclaimOrphan(cwd, (m) => logs.push(m))).toBe(true)
  expect(isAlive(c.pid!)).toBe(false)
  expect(logs[0]).toContain(`pid ${c.pid}`)
  expect(await stablePort(cwd, () => {})).toBe(port)
})

test("a pid file naming a dead process is ignored", async () => {
  const { cwd, c } = await setup(LOOM) // something answers on the port, but not the pid named
  const dead = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" })
  await new Promise((r) => dead.once("exit", r))
  writeFileSync(join(cwd, ".loom", "loom.pid"), String(dead.pid))
  expect(await reclaimOrphan(cwd, () => {})).toBe(false)
  expect(isAlive(c.pid!)).toBe(true)
})

test("a live process on the port that does not answer like Loom is not killed; the port is replaced", async () => {
  const { cwd, port, c } = await setup(`r.statusCode=200;r.end("hello")`)
  writeFileSync(join(cwd, ".loom", "loom.pid"), String(c.pid))
  expect(await reclaimOrphan(cwd, () => {})).toBe(false)
  expect(isAlive(c.pid!)).toBe(true)
  expect(await stablePort(cwd, () => {})).not.toBe(port)
})
