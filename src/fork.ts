// Consuming the OpenCode fork. The fork's packages declare `workspace:*` and `catalog:` deps that only
// resolve inside its monorepo, and its `exports` point at TypeScript sources. So loom-code imports the
// SDK entry by path from the checkout (OPENCODE_FORK, default ../opencode, where `bun install` has been
// run) and bun resolves everything below it from the fork's own node_modules. The fork is never built
// or modified. Type-checking the fork's sources from here costs ~25s and reports hundreds of errors
// under loom-code's stricter tsconfig, so the shapes loom-code uses are declared below instead; they are
// held to the fork by test/fork-seams.test.ts, which drives the real hooks, and by FORK_PIN.
import { existsSync } from "node:fs"
import { resolve } from "node:path"

export function forkPath(): string {
  return resolve(process.env.OPENCODE_FORK ?? resolve(import.meta.dir, "../../opencode"))
}

export type Hook<E> = (name: string, callback: (event: E) => Promise<void> | void) => Promise<unknown>

export interface PermissionEvaluation {
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  effect: "allow" | "deny" | "ask"
  message?: string
}
export interface ToolExecuteBefore {
  tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  input: unknown
}
export interface ToolExecuteAfter {
  readonly tool: string
  readonly sessionID: string
  readonly id: string
  readonly input: unknown
  readonly status: "completed" | "error"
  readonly result?: { readonly output?: unknown; readonly metadata?: Record<string, unknown> }
  readonly error?: { readonly message: string }
}
export interface ModelRequest {
  readonly sessionID: string
  readonly kind: string
  refuse?: { reason: string }
}
export interface ShellCreateBefore {
  command: string
  cwd: string
  timeout: number
  shell: string
  env: Record<string, string | undefined>
}

export interface AgentDraft {
  mode: "subagent" | "primary" | "all"
  description?: string
  instructions?: string | { selected: string; unselected: string }
  permissions: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
}
export interface AgentEditor {
  list(): readonly { id: string }[]
  update(id: string, update: (agent: AgentDraft) => void): void
}
export interface ToolDefinition {
  name: string
  description: string
  input: Record<string, unknown>
  options?: { codemode?: boolean }
  execute(input: any, context: { sessionID: string; agent: string }): Promise<{ content?: string; metadata?: Record<string, unknown> }>
}
export interface ToolEditor {
  add(tool: ToolDefinition): void
}
export interface SessionInfo {
  parentID?: string
  tokens: SessionTokens
  time?: { busy?: unknown; idle?: unknown }
}

/** The slice of the fork's Promise plugin context loom-code uses. */
export interface PluginContext {
  readonly agent: { readonly transform: (cb: (editor: AgentEditor) => void) => Promise<unknown> }
  readonly permission: { readonly hook: (name: "evaluate", cb: (e: PermissionEvaluation) => Promise<void> | void) => Promise<unknown> }
  readonly tool: {
    readonly transform: (cb: (editor: ToolEditor) => void) => Promise<unknown>
    readonly hook: {
      (name: "execute.before", cb: (e: ToolExecuteBefore) => Promise<void> | void): Promise<unknown>
      (name: "execute.after", cb: (e: ToolExecuteAfter) => Promise<void> | void): Promise<unknown>
    }
  }
  readonly session: {
    readonly hook: {
      (name: "model.request", cb: (e: ModelRequest) => Promise<void> | void): Promise<unknown>
      (name: "experimental.idle", cb: (e: { readonly sessionID: string }) => Promise<void> | void): Promise<unknown>
    }
    readonly get: (input: { sessionID: string }) => Promise<SessionInfo>
    readonly synthetic: (input: { sessionID: string; text: string; description?: string; delivery?: "steer" | "queue"; metadata?: Record<string, unknown> }) => Promise<unknown>
    readonly interrupt: (input: { sessionID: string; resume?: boolean }) => Promise<unknown>
  }
  readonly shell: { readonly hook: (name: "create.before", cb: (e: ShellCreateBefore) => Promise<void> | void) => Promise<unknown> }
}
export interface ForkPlugin {
  readonly id: string
  readonly setup: (ctx: PluginContext) => Promise<void | (() => Promise<void> | void)> | void | (() => Promise<void> | void)
}
export interface SessionTokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}
export interface ForkEvent {
  type: string
  data?: any
}
export interface ForkHost {
  readonly events?: { subscribe(input?: { signal?: AbortSignal }): AsyncIterable<ForkEvent> }
  readonly sessions: {
    create(input: { location: { directory: string }; model?: { id: string; providerID: string }; metadata?: Record<string, unknown> }): Promise<{ id: string }>
    get(input: { sessionID: string }): Promise<{ id: string; tokens: SessionTokens; outcome?: string }>
    prompt(input: { sessionID: string; text: string }): Promise<unknown>
  }
  readonly experimental: { readonly session: { wait(input: { sessionID: string }): Promise<void> } }
  close(): Promise<void>
}
export interface ForkCreateOptions {
  plugins: ForkPlugin[]
  database?: { path: string }
  config?: { directory?: string; project?: boolean; claude?: boolean; content?: string }
  models?: { fetch: boolean }
  fs?: { filewatcher?: boolean }
  instructions?: { claude?: boolean }
}
export interface Fork {
  OpenCode: { create(options: ForkCreateOptions): Promise<ForkHost> }
}
/** The SDK's own constructor behind `OpenCode.create`, which also hands back the host: `host.handler` is the embedded HTTP routes (--watch). */
export interface ForkWithHost {
  PromiseSdk: { createWithHost(options: ForkCreateOptions): Promise<{ sdk: ForkHost; host: { handler(request: Request): Promise<Response> } }> }
}

export async function loadFork(): Promise<Fork> {
  const root = forkPath()
  const entry = resolve(root, "packages/sdk/src/index.ts")
  if (!existsSync(entry)) throw new Error(`the OpenCode fork is not at ${root} (set OPENCODE_FORK; run bun install there)`)
  return (await import(entry)) as Fork
}

export async function loadForkWithHost(): Promise<ForkWithHost> {
  const entry = resolve(forkPath(), "packages/sdk/src/internal/promise.ts")
  if (!existsSync(entry)) throw new Error(`the OpenCode fork is not at ${forkPath()} (set OPENCODE_FORK; run bun install there)`)
  return (await import(entry)) as ForkWithHost
}
