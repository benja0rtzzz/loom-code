// `loom-code view`: a finished run's session served read-only from its database, no model reachable; and the app's
// viewer pool (at most one per run, gone on stop).
import { afterAll, expect, test } from "bun:test"
import { existsSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { prepareBin } from "../src/launcher"
import { forkPath } from "../src/fork"
import { runTask } from "../src/run"
import { startViewer, viewConfig } from "../src/view"
import { parseWatch } from "../src/app/watchfile"
import { createViewers } from "../src/app/viewers"
import { FakeLoom } from "./fake-loom"
import { FakeModel } from "./fake-model"
import { makeIR, tmp } from "./fixtures"

const loom = new FakeLoom()
afterAll(() => loom.stop())
const { OpenCode } = (await import(join(forkPath(), "packages/client/src/promise/index.ts"))) as any
const auth = (password: string) => ({ authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` })

/** A finished run: the fake model answered once; returns its run dir, session and the model. */
async function finishedRun() {
  const model = new FakeModel([{ text: "the transcript answer" }])
  const dir = tmp("loom-view-")
  const irPath = join(dir, "ir.json")
  writeFileSync(irPath, JSON.stringify(makeIR(loom.url)))
  const ws = tmp("loom-ws-")
  Bun.spawnSync(["git", "init", "-q", ws])
  const runDir = join(dir, "run")
  const r = await runTask({
    irPath,
    task: "do the thing",
    workspace: ws,
    runDir,
    forkConfig: { model: "custom/fake", ...model.config },
    forkOptions: { models: { fetch: false } },
    plugin: { wrapSpawn: (c) => c, shipIntervalMs: 50, escalationTimeoutMs: 500 },
    env: { LOOM_TEST_TOKEN: "t" },
    announce: () => {},
  })
  return { runDir, session: r.session, model }
}

test("the viewer serves a finished run's session behind its password and calls no model", async () => {
  const { runDir, session, model } = await finishedRun()
  const afterRun = model.requests.length
  expect(afterRun).toBeGreaterThan(0)
  expect(viewConfig().enabled_providers).toEqual([])
  const lines: string[] = []
  const viewer = await startViewer({ runDir, announce: (l) => lines.push(l) })
  try {
    expect(viewer.session).toBe(session)
    expect(parseWatch(lines[0]!)).toMatchObject({ url: viewer.watch.url, password: viewer.watch.password, session })
    expect((await fetch(`${viewer.watch.url}/api/session/${session}`)).status).toBe(401)
    const messages = await fetch(`${viewer.watch.url}/api/session/${session}/message`, { headers: auth(viewer.watch.password) })
    expect(messages.status).toBe(200)
    expect(await messages.text()).toContain("the transcript answer")
    // Prompting the session through the viewer cannot reach a model: no provider is enabled and the fake sees nothing.
    const c = OpenCode.make({ baseUrl: viewer.watch.url, headers: auth(viewer.watch.password) })
    await Promise.resolve(c.session.prompt({ sessionID: session, text: "say more" })).catch(() => {})
    await new Promise((r) => setTimeout(r, 1500))
    expect(model.requests.length).toBe(afterRun)
  } finally {
    await viewer.stop()
    model.stop()
  }
}, 60000)

test("the app's viewer pool starts one viewer per run, writes view.txt owner-only, and stops it on stop", async () => {
  const { runDir, session, model } = await finishedRun()
  const bin = prepareBin(tmp("loom-viewbin-"))
  const pool = createViewers({ command: join(bin, "loom-code"), env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
  try {
    const [a, b] = await Promise.all([pool.open("L1", runDir), pool.open("L1", runDir)])
    const c = await pool.open("L1", runDir)
    expect(pool.spawned).toBe(1)
    expect(b).toEqual(a)
    expect(c).toEqual(a)
    expect(a.session).toBe(session)
    expect(existsSync(join(runDir, "view.txt"))).toBe(true)
    expect(statSync(join(runDir, "view.txt")).mode & 0o777).toBe(0o600)
    expect((await fetch(`${a.url}/api/session/${session}`)).status).toBe(401)
    await pool.stopAll()
    const answers = await fetch(`${a.url}/api/session/${session}`).then(() => true, () => false)
    expect(answers).toBe(false)
    // after a stop a new open starts a new viewer
    const again = await pool.open("L1", runDir)
    expect(pool.spawned).toBe(2)
    expect(again.url).not.toBe(a.url)
  } finally {
    await pool.stopAll()
    model.stop()
  }
}, 90000)
