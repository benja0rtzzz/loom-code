// The verdict over one tool call against a policy IR: the same function as Loom's
// src/loom/delegated/verdict.py, held to it by corpus/policy_corpus.json (ADR 0016).
//
// Library choice:
//  - CEL: @marcbachmann/cel-js, a maintained, dependency-free CEL implementation with
//    typed evaluation and custom functions. Its built-in `string.matches` uses JS RegExp
//    (backtracking, not RE2), so it is not trusted here.
//  - Regex: re2js, a pure-JS port of RE2 (linear time, RE2 syntax), no native build.
//  - `matches(s, re)` is registered as a global function backed by re2js, which is the
//    form the bundle contract documents. The method form `s.matches(re)` cannot be
//    overridden (the library forbids overlapping overloads), so a rule using it is
//    refused and fails closed to deny rather than running under JS regex semantics.
import { Environment, type ASTNode } from "@marcbachmann/cel-js"
import { RE2JS } from "re2js"
import type { IR } from "./ir"

export type VerdictName = "auto" | "parent" | "human" | "deny"
export interface Verdict {
  verdict: VerdictName
  reason: string
}
export interface Call {
  tool: string
  input: Record<string, unknown>
  agent: { name: string; depth: number }
  workspace: string
}

// Most severe first; ties keep rule order (first wins).
const SEVERITY: Record<string, number> = { deny: 3, human: 2, parent: 1 }

const env = new Environment({ unlistedVariablesAreDyn: false })
  .registerVariable("tool", "dyn")
  .registerVariable("input", "dyn")
  .registerVariable("agent", "dyn")
  .registerVariable("workspace", "dyn")
  .registerFunction("matches(string, string): bool", (text: string, pattern: string) => RE2JS.compile(pattern).matcher(text).find())

// JSON -> CEL values: integers become bigint (CEL int), the rest map directly. Matches
// what celpy's json_to_cel does, so `agent.depth > 0` compares int to int.
function toCel(value: unknown): unknown {
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) : value
  if (Array.isArray(value)) return value.map(toCel)
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toCel(v)]))
  return value
}

function usesMethodMatches(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(usesMethodMatches)
  if (typeof node !== "object" || node === null) return false
  const ast = node as ASTNode
  if (ast.op === "rcall" && (ast.args as unknown[])[0] === "matches") return true
  return usesMethodMatches(ast.args)
}

function fires(when: string, call: Call): boolean {
  const parsed = env.parse(when)
  if (usesMethodMatches(parsed.ast)) throw new Error("matches() must be called as matches(s, re)")
  const result = parsed({ tool: call.tool, input: toCel(call.input), agent: toCel(call.agent), workspace: call.workspace })
  if (typeof result !== "boolean") throw new TypeError(`\`when\` is not a bool`)
  return result
}

function instant(value: unknown): number {
  const text = String(value)
  // A timestamp without a zone is unreadable, as in verdict.py.
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) throw new Error(`timestamp ${JSON.stringify(text)} has no zone`)
  const ms = Date.parse(text)
  if (Number.isNaN(ms)) throw new Error(`timestamp ${JSON.stringify(text)} is not readable`)
  return ms
}

// A spawn is a call to the runtime's subagent tool naming the child by alias (ir.py: SPAWN_TOOL,
// SPAWN_ALIAS_FIELD). Its floor is the child's approval (ADR 0016 section 7).
const SPAWN_TOOL = "subagent"
const SPAWN_ALIAS_FIELD = "agent"

export type VerdictIR = Pick<IR, "lease"> & Partial<Pick<IR, "tools" | "capability" | "children">>

function spawnFloor(ir: VerdictIR, call: Call): Verdict | null {
  if (call.tool !== SPAWN_TOOL) return null
  try {
    const children = ir.children
    if (!children) throw new Error("no children block")
    const alias = (call.input as Record<string, unknown>)[SPAWN_ALIAS_FIELD]
    const generation = call.agent.depth + 1
    if (ir.capability?.approval === "deny") return out("deny", "the delegated method is denied")
    if (!ir.capability) throw new Error("no capability block")
    if (generation > children.max_depth) return out("deny", `spawn would be generation ${generation}, past children.max_depth`)
    if (typeof alias !== "string" || !Object.hasOwn(children.agents, alias)) throw new Error(`alias ${JSON.stringify(alias)} is not declared`)
    const approval: unknown = children.agents[alias]!.approval
    if (approval === null || approval === undefined || approval === "auto") return null
    if (typeof approval !== "string" || !Object.hasOwn(SEVERITY, approval)) return out("deny", `child ${JSON.stringify(alias)} approval ${JSON.stringify(approval)} is not a floor`)
    return out(approval as VerdictName, `child ${JSON.stringify(alias)} approval floor`)
  } catch (error) {
    return out("deny", `spawn unreadable or undeclared: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const out = (verdict: VerdictName, reason: string): Verdict => ({ verdict, reason })

export function verdict(ir: VerdictIR, call: Call, now: string | Date, currentEpoch: number): Verdict {
  const lease = ir.lease
  let expired: boolean
  let revoked: boolean
  try {
    expired = (now instanceof Date ? now.getTime() : instant(now)) >= instant(lease.expires_at)
    revoked = lease.epoch < currentEpoch
  } catch (error) {
    return out("deny", `lease unreadable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (expired) return out("deny", "lease expired")
  if (revoked) return out("deny", "epoch revoked")

  let fired: Verdict | null = spawnFloor(ir, call)
  // Own keys only: a tool named `constructor` or `__proto__` has no rules, it does not reach Object.prototype.
  // A declared child's calls are judged by the parent's rules and by its own table: the stricter verdict stands,
  // and a tie keeps the parent's, since its rules come first.
  const agents = ir.children?.agents
  const child = agents && Object.hasOwn(agents, call.agent.name) ? agents[call.agent.name] : undefined
  const rulesOf = (tools: VerdictIR["tools"]) => (tools && Object.hasOwn(tools, call.tool) ? tools[call.tool]! : [])
  for (const rule of [...rulesOf(ir.tools), ...rulesOf(child?.tools)]) {
    let candidate: Verdict
    try {
      if (!Object.hasOwn(SEVERITY, rule.then)) throw new Error(`then ${JSON.stringify(rule.then)} is not a verdict`)
      if (!fires(rule.when, call)) continue
      candidate = out(rule.then, rule.reason)
    } catch (error) {
      candidate = out("deny", `rule error: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (fired === null || SEVERITY[candidate.verdict]! > SEVERITY[fired.verdict]!) fired = candidate
  }
  return fired ?? out("auto", "no rule fires")
}
