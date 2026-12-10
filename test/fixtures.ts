import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseIR, type IR } from "../src/ir"

export function tmp(prefix = "loom-code-"): string {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix))
}

export function makeIR(loomUrl: string, over: Partial<IR> = {}): IR {
  return parseIR({
    ir_version: 1,
    bundle: { name: "b", revision: "r1", hash: "sha256:00" },
    capability: { method: "code", approval: "auto" },
    tools: {},
    children: { max_depth: 1, max_children: 2, agents: {} },
    budget: { max_calls: null, max_tokens: null },
    lease: { id: "lease-1", epoch: 1, expires_at: "2099-01-01T00:00:00Z" },
    loom: { url: loomUrl, adapter: "code-outbox", token_env: "LOOM_TEST_TOKEN" },
    inference: { provider: "custom", model: "fake" },
    ...over,
  })
}
