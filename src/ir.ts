// The policy IR exactly as Loom's `compile_ir` (src/loom/delegated/ir.py) emits it.
// Loom compiles; loom-code only reads. The loader validates the shape and refuses an
// unknown ir_version (ADR 0016: the IR is versioned, a runtime never guesses at a newer one).

import { assertChildrenSupported } from "./children"

export const IR_VERSION = 1

export type Approval = "auto" | "parent" | "human" | "deny"
export type RuleVerdict = "deny" | "human" | "parent"

export interface ToolRule {
  when: string
  then: RuleVerdict
  reason: string
}

export interface ChildAgent {
  description: string
  tools: Record<string, ToolRule[]>
  background: boolean
  ttl_seconds: number | null
  max_depth: number
  approval: Approval | null
  instructions: string[]
}

export interface IR {
  ir_version: 1
  bundle: { name: string; revision: string; hash: string }
  capability: { method: string; approval: Approval }
  tools: Record<string, ToolRule[]>
  children: {
    max_depth: number
    max_children: number
    agents: Record<string, ChildAgent>
  }
  budget: { max_calls: number | null; max_tokens: number | null }
  lease: { id: string; epoch: number; expires_at: string }
  loom: { url: string; adapter: string; token_env: string | null }
  inference: { provider: string; model: string | null }
}

export class IRError extends Error {}

type Obj = Record<string, unknown>

function obj(value: unknown, path: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new IRError(`${path}: expected an object`)
  return value as Obj
}
function str(value: unknown, path: string): string {
  if (typeof value !== "string") throw new IRError(`${path}: expected a string`)
  return value
}
function int(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new IRError(`${path}: expected an integer`)
  return value
}
function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new IRError(`${path}: expected a boolean`)
  return value
}
function nullable<T>(value: unknown, path: string, read: (v: unknown, p: string) => T): T | null {
  return value === null ? null : read(value, path)
}
function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const text = str(value, path)
  if (!(allowed as readonly string[]).includes(text)) throw new IRError(`${path}: ${JSON.stringify(text)} is not one of ${allowed.join(", ")}`)
  return text as T
}

function rules(value: unknown, path: string): Record<string, ToolRule[]> {
  const out: Record<string, ToolRule[]> = {}
  for (const [tool, list] of Object.entries(obj(value, path))) {
    if (!Array.isArray(list)) throw new IRError(`${path}.${tool}: expected a list`)
    out[tool] = list.map((raw, i) => {
      const r = obj(raw, `${path}.${tool}[${i}]`)
      return {
        when: str(r.when, `${path}.${tool}[${i}].when`),
        then: oneOf(r.then, `${path}.${tool}[${i}].then`, ["deny", "human", "parent"] as const),
        reason: str(r.reason, `${path}.${tool}[${i}].reason`),
      }
    })
  }
  return out
}

const APPROVALS = ["auto", "parent", "human", "deny"] as const

/** Validate parsed JSON as an IR. Throws IRError naming the first bad field. */
const CHILD_FIELDS = new Set(["description", "tools", "background", "ttl_seconds", "max_depth", "approval", "instructions"])

export function parseIR(raw: unknown): IR {
  const root = obj(raw, "ir")
  if (root.ir_version !== IR_VERSION) throw new IRError(`ir_version ${JSON.stringify(root.ir_version)} is not supported (this runtime reads ${IR_VERSION})`)
  const bundle = obj(root.bundle, "bundle")
  const capability = obj(root.capability, "capability")
  const children = obj(root.children, "children")
  const budget = obj(root.budget, "budget")
  const lease = obj(root.lease, "lease")
  const loom = obj(root.loom, "loom")
  const inference = obj(root.inference, "inference")
  const agents: Record<string, ChildAgent> = {}
  for (const [alias, rawAgent] of Object.entries(obj(children.agents, "children.agents"))) {
    const p = `children.agents.${alias}`
    const a = obj(rawAgent, p)
    for (const key of Object.keys(a)) if (!CHILD_FIELDS.has(key)) throw new IRError(`${p}.${key}: no such field`)
    if (!Array.isArray(a.instructions)) throw new IRError(`${p}.instructions: expected a list`)
    agents[alias] = {
      description: str(a.description, `${p}.description`),
      tools: rules(a.tools, `${p}.tools`),
      background: bool(a.background, `${p}.background`),
      ttl_seconds: nullable(a.ttl_seconds, `${p}.ttl_seconds`, int),
      max_depth: int(a.max_depth, `${p}.max_depth`),
      approval: nullable(a.approval, `${p}.approval`, (v, q) => oneOf(v, q, APPROVALS)),
      instructions: a.instructions.map((s, i) => str(s, `${p}.instructions[${i}]`)),
    }
  }
  return {
    ir_version: IR_VERSION,
    bundle: { name: str(bundle.name, "bundle.name"), revision: str(bundle.revision, "bundle.revision"), hash: str(bundle.hash, "bundle.hash") },
    capability: { method: str(capability.method, "capability.method"), approval: oneOf(capability.approval, "capability.approval", APPROVALS) },
    tools: rules(root.tools, "tools"),
    children: { max_depth: int(children.max_depth, "children.max_depth"), max_children: int(children.max_children, "children.max_children"), agents },
    budget: { max_calls: nullable(budget.max_calls, "budget.max_calls", int), max_tokens: nullable(budget.max_tokens, "budget.max_tokens", int) },
    lease: { id: str(lease.id, "lease.id"), epoch: int(lease.epoch, "lease.epoch"), expires_at: str(lease.expires_at, "lease.expires_at") },
    loom: { url: str(loom.url, "loom.url"), adapter: str(loom.adapter, "loom.adapter"), token_env: nullable(loom.token_env, "loom.token_env", str) },
    inference: { provider: str(inference.provider, "inference.provider"), model: nullable(inference.model, "inference.model", str) },
  }
}

/** Read and validate an IR file. */
export async function loadIR(path: string): Promise<IR> {
  let raw: unknown
  try {
    raw = JSON.parse(await Bun.file(path).text())
  } catch (error) {
    throw new IRError(`cannot read IR ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const ir = parseIR(raw)
  assertChildrenSupported(ir)
  return ir
}
