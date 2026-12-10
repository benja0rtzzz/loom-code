// The issue's tricky cases, driven through the CLI against the real fork and the fake OpenAI-compatible
// model: every failure ends the run with one {error, session} line, exit 1, and the outbox stays
// consistent (every before-line has its after-line or is the last thing in flight; nothing is torn).
import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { main } from "../src/cli"
import { assertSandboxAvailable } from "../src/sandbox"
import { FakeLoom } from "./fake-loom"
import { FakeModel, type Step } from "./fake-model"
import { makeIR, tmp } from "./fixtures"

const loom = new FakeLoom()
afterAll(() => loom.stop())
beforeEach(() => {
  loom.lease = { epoch: 1, expires_at: "2099-01-01T00:00:00Z", revoked: false }
  loom.observationKeys.clear()
  loom.observationRecords = []
  loom.requests = []
})

async function cli(script: Step[] | ((body: any, n: number) => Step), providerSettings: Record<string, unknown> = {}, plugin: Record<string, unknown> = {}, seedOutbox?: string) {
  const model = new FakeModel(script)
  const dir = tmp("loom-tricky-")
  const ws = tmp("loom-ws-")
  Bun.spawnSync(["git", "init", "-q", ws])
  writeFileSync(join(ws, "a.txt"), "hello\n")
  const irPath = join(dir, "ir.json")
  writeFileSync(irPath, JSON.stringify(makeIR(loom.url)))
  const runDir = join(dir, "run")
  if (seedOutbox !== undefined) {
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, "outbox.jsonl"), seedOutbox)
  }
  const logs: string[] = []
  const real = console.log
  console.log = (s: string) => void logs.push(s)
  let code: number
  try {
    code = await main(["run", "--ir", irPath, "--task", "t", "--workspace", ws, "--run-dir", runDir], {
      forkConfig: { model: "custom/fake", ...model.configWith(providerSettings) },
      forkOptions: { models: { fetch: false } },
      plugin: { wrapSpawn: (c: string[]) => c, shipIntervalMs: 50, ...plugin },
      env: { LOOM_TEST_TOKEN: "t" },
    })
  } finally {
    console.log = real
    model.stop()
  }
  const text = (() => {
    try {
      return readFileSync(join(runDir, "outbox.jsonl"), "utf8")
    } catch {
      return ""
    }
  })()
  const outbox = text.split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)]
    } catch {
      return seedOutbox === undefined ? [JSON.parse(l)] : [] // only a seeded corrupt line may be unreadable
    }
  })
  expect(logs).toHaveLength(1)
  return { code, result: JSON.parse(logs[0]!), outbox, model, runDir }
}

// Each tool call that was started has its after-line, so Loom's record is not left half-open.
function consistent(outbox: { key: string }[]) {
  const befores = outbox.filter((l) => l.key.endsWith(":before")).map((l) => l.key.slice(0, -":before".length))
  const afters = new Set(outbox.filter((l) => l.key.endsWith(":after")).map((l) => l.key.slice(0, -":after".length)))
  for (const b of befores) expect(afters.has(b)).toBe(true)
}

test("provider 500: the run ends {error, session} exit 1", async () => {
  const r = await cli((b) => (b.tools ? { status: 500 } : { text: "t" }))
  expect(r.code).toBe(1)
  expect(r.result.error).toMatch(/500|fake provider/i)
  expect(r.result.session).toMatch(/^ses_/)
  consistent(r.outbox)
}, 120_000)

test("provider 401 (revoked key): the run ends {error, session} exit 1 without retrying forever", async () => {
  const r = await cli(() => ({ status: 401 }))
  expect(r.code).toBe(1)
  expect(r.result.error).toMatch(/401|unauthori|fake provider|api key/i)
  expect(r.result.session).toMatch(/^ses_/)
  expect(r.model.requests.filter((b) => b.tools).length).toBeLessThanOrEqual(2)
  consistent(r.outbox)
}, 120_000)

test("a provider that hangs past the header timeout ends the run {error, session} exit 1", async () => {
  const started = Date.now()
  const r = await cli(() => ({ hang: true }), { headerTimeout: 300 })
  expect(r.code).toBe(1)
  expect(r.result.error).toMatch(/timed out|timeout/i)
  expect(r.result.session).toMatch(/^ses_/)
  expect(Date.now() - started).toBeLessThan(100_000)
  consistent(r.outbox)
}, 120_000)

test("malformed model output (a broken stream, then an unknown tool) ends or recovers without a torn outbox", async () => {
  const r = await cli(() => ({ raw: "data: {not json\n\ndata: [DONE]\n\n" }))
  expect(r.code).toBe(1)
  expect(r.result.error).toBeString()
  expect(r.result.session).toMatch(/^ses_/)
  consistent(r.outbox)

  // A tool call with garbage arguments is a tool error the model sees; the run still answers and the call is recorded.
  const bad = await cli([{ tool: "read", input: { nonsense: 1 } }, { text: "recovered" }])
  expect(bad.code).toBe(0)
  expect(bad.result.message).toBe("recovered")
  consistent(bad.outbox)
}, 120_000)

test("OpenCode crashing mid-tool: a tool that throws is an error outcome in the outbox and the run still ends cleanly", async () => {
  // The fork cannot be told to die from outside; a read of a missing file is the tool failing mid-call.
  const r = await cli([{ tool: "read", input: { path: "does-not-exist.txt" } }, { text: "saw the error" }])
  expect(r.code).toBe(0)
  expect(r.outbox.at(-1)).toMatchObject({ outcome: { status: "error" } })
  consistent(r.outbox)
}, 120_000)

test("sandbox-exec missing at run start: {error} exit 1 before anything runs", async () => {
  // The same check runTask makes first; with a path that does not exist it throws before the fork is loaded.
  expect(() => assertSandboxAvailable("/nonexistent/sandbox-exec", "darwin")).toThrow(/refuses to run without the OS sandbox/)
  const model = new FakeModel([{ text: "never" }])
  const dir = tmp("loom-nosbx-")
  const irPath = join(dir, "ir.json")
  writeFileSync(irPath, JSON.stringify(makeIR(loom.url)))
  const logs: string[] = []
  const real = console.log
  console.log = (s: string) => void logs.push(s)
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: "linux" })
  try {
    const code = await main(["run", "--ir", irPath, "--task", "t", "--workspace", dir, "--run-dir", join(dir, "run")], { env: { LOOM_TEST_TOKEN: "t" } })
    expect(code).toBe(1)
    expect(JSON.parse(logs[0]!)).toMatchObject({ error: expect.stringMatching(/macOS sandbox/), session: null })
    expect(model.requests).toHaveLength(0)
    expect(loom.requests).toHaveLength(0) // nothing ran: Loom was never asked anything
  } finally {
    Object.defineProperty(process, "platform", realPlatform)
    console.log = real
    model.stop()
  }
})

test("a corrupt outbox line makes the run fail loudly: {error, session} exit 1, nothing after it shipped", async () => {
  const r = await cli([{ tool: "read", input: { path: "a.txt" } }, { text: "done" }], {}, {}, "{this is not json}\n")
  expect(r.code).toBe(1)
  expect(r.result.error).toMatch(/audit outbox cannot be shipped.*not valid JSON/)
  expect(r.result.session).toMatch(/^ses_/)
  expect(loom.observationRecords).toHaveLength(0)
}, 60_000)
