// A governed run loads only its declared provider and probes no other local port (README: enforcement notes).
// The fork's local-provider plugins poll 127.0.0.1:8000 (vLLM), :11434 (Ollama) and :1234 (LM Studio); this
// test listens on those ports and proves the control config is probed and the governed config is not.
import { expect, test } from "bun:test"
import { join } from "node:path"
import { forkConfig, LOCAL_DISCOVERY_PROVIDERS } from "../src/run"
import { loadForkWithHost } from "../src/fork"
import { FakeModel } from "./fake-model"
import { makeIR, tmp } from "./fixtures"

const PORTS = [8000, 11434, 1234]

test("forkConfig names the declared provider only and disables the others' discovery", () => {
  const cfg = forkConfig(makeIR("http://x"), { providers: { custom: { settings: { baseURL: "http://m" } } } }, "key") as any
  expect(cfg.enabled_providers).toEqual(["custom"])
  for (const p of LOCAL_DISCOVERY_PROVIDERS) expect(cfg.providers[p].settings.baseURL).toBe("")
  expect(cfg.providers.custom.settings).toEqual({ baseURL: "http://m", apiKey: "key" })
})

test("a declared local provider keeps its own discovery", () => {
  const cfg = forkConfig(makeIR("http://x", { inference: { provider: "vllm", model: "m" } })) as any
  expect(cfg.enabled_providers).toEqual(["vllm"])
  expect(cfg.providers.vllm).toBeUndefined()
  expect(cfg.providers.ollama.settings.baseURL).toBe("")
})

async function probes(config: Record<string, unknown>): Promise<string[]> {
  const hits: string[] = []
  const servers: ReturnType<typeof Bun.serve>[] = []
  for (const port of PORTS) {
    try {
      servers.push(Bun.serve({ hostname: "127.0.0.1", port, fetch: (req) => (hits.push(`${port}${new URL(req.url).pathname}`), new Response("no", { status: 404 })) }))
    } catch {
      for (const s of servers) s.stop(true)
      return ["unbindable"]
    }
  }
  const state = tmp("loom-disc-")
  const fork = await loadForkWithHost()
  const created = await fork.PromiseSdk.createWithHost({
    plugins: [],
    database: { path: join(state, "opencode.db") },
    config: { directory: join(state, "config"), project: false, claude: false, content: JSON.stringify(config) },
    models: { fetch: false },
    instructions: { claude: false },
    fs: { filewatcher: false },
  } as never)
  try {
    // Providers load, and local discovery starts, when the first model or provider list is needed.
    await (created.sdk as unknown as { provider: { list(i: object): Promise<unknown> } }).provider.list({ location: { directory: state } })
    await new Promise((r) => setTimeout(r, 2000))
  } finally {
    await created.sdk.close()
    for (const s of servers) s.stop(true)
  }
  return hits
}

test("the fork probes the local ports without the switch and none with it", async () => {
  const model = new FakeModel([])
  try {
    const control = await probes({ model: "custom/fake", ...model.config })
    if (control[0] === "unbindable") return console.warn("discovery test skipped: a local provider port is in use")
    expect(control.length).toBeGreaterThan(0) // the probe exists, so silence below means something
    const governed = await probes(forkConfig(makeIR("http://x"), { model: "custom/fake", ...model.config }))
    expect(governed).toEqual([])
  } finally {
    model.stop()
  }
}, 30000)
