import { expect, test } from "bun:test"
import { verdict, type Call, type VerdictIR } from "../src/verdict"

interface Case {
  name: string
  ir: VerdictIR & { tools?: Record<string, { when: string; then: "deny" | "human" | "parent"; reason: string }[]> }
  call: Call
  now: string
  current_epoch: number
  expect: { verdict: string }
}

const corpus: Case[] = await Bun.file(new URL("../corpus/policy_corpus.json", import.meta.url)).json()

for (const c of corpus) {
  test(`corpus: ${c.name}`, () => {
    const got = verdict(c.ir, c.call, c.now, c.current_epoch)
    expect(got.verdict).toBe(c.expect.verdict as never)
  })
}

test("matches() is RE2: lookahead is a rule error, so deny", () => {
  const ir = { lease: corpus[2]!.ir.lease, tools: { bash: [{ when: 'matches(input.command, "^(?=git)")', then: "parent" as const, reason: "r" }] } }
  const got = verdict(ir, { tool: "bash", input: { command: "git x" }, agent: { name: "a", depth: 0 }, workspace: "/w" }, "2026-12-08T00:00:00Z", 2)
  expect(got.verdict).toBe("deny")
})

test("the vendored corpus equals Loom's when LOOM_REPO is set", async () => {
  const repo = process.env.LOOM_REPO
  if (!repo) return
  const theirs = await Bun.file(`${repo}/tests/fixtures/delegated/policy_corpus.json`).text()
  const ours = await Bun.file(new URL("../corpus/policy_corpus.json", import.meta.url)).text()
  expect(ours).toBe(theirs)
})

test("tool names that are Object.prototype members have no rules and do not throw", () => {
  const ir = { lease: corpus[2]!.ir.lease, tools: { bash: [{ when: "true", then: "deny" as const, reason: "r" }] } }
  for (const tool of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
    expect(verdict(ir, { tool, input: {}, agent: { name: "a", depth: 0 }, workspace: "/w" }, "2026-12-08T00:00:00Z", 2).verdict).toBe("auto")
  }
  // A rule whose `then` is a prototype member is not a verdict: deny, not a crash.
  const odd = { lease: ir.lease, tools: { bash: [{ when: "true", then: "toString" as never, reason: "r" }] } }
  expect(verdict(odd, { tool: "bash", input: {}, agent: { name: "a", depth: 0 }, workspace: "/w" }, "2026-12-08T00:00:00Z", 2).verdict).toBe("deny")
})
