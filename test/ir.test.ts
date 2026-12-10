import { expect, test } from "bun:test"
import { IRError, parseIR } from "../src/ir"

const ir = {
  ir_version: 1,
  bundle: { name: "b", revision: "r1", hash: "sha256:00" },
  capability: { method: "code", approval: "human" },
  tools: { bash: [{ when: "true", then: "deny", reason: "x" }] },
  children: { max_depth: 1, max_children: 2, agents: { w: { description: "d", tools: {}, background: true, ttl_seconds: null, max_depth: 0, approval: null, instructions: [] } } },
  budget: { max_calls: null, max_tokens: 100 },
  lease: { id: "l", epoch: 1, expires_at: "2026-12-09T00:00:00Z" },
  loom: { url: "http://x", adapter: "a", token_env: "T" },
  inference: { provider: "p", model: null },
}

test("a well-formed IR loads", () => {
  expect(parseIR(ir).capability.method).toBe("code")
})
test("an unknown ir_version is refused", () => {
  expect(() => parseIR({ ...ir, ir_version: 2 })).toThrow(IRError)
})
test("a malformed field names its path", () => {
  expect(() => parseIR({ ...ir, lease: { ...ir.lease, epoch: "1" } })).toThrow(/lease\.epoch/)
})
