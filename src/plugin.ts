// The OpenCode plugin that enforces the policy IR (ADR 0016). Seams, each read in the fork:
//  - tool.hook("execute.before"): throwing refuses the call before the tool runs (the Promise
//    adapter turns any throw into a Tool.Error). Lease, verdict and escalation run here.
//  - permission.hook("evaluate"): OpenCode must never prompt anyone, so an `ask` becomes `deny`;
//    Loom's own door (escalation) is the only approval path. A bad lease denies everything.
//  - session.hook("model.request"): `refuse` (fork patch 1, PATCHES.md) stops a model call once
//    the budget is spent or the lease is gone.
//  - shell.hook("create.before"): every spawned command runs under the OS sandbox (rule 6).
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { assertChildrenSupported, ChildTracker, REPORT_TOOL, SPAWN_TOOL } from "./children"
import { BoundedSet } from "./bounded"
import { scrubEnv } from "./env"
import { Governor, type Decision, type GovernorOptions } from "./governor"
import type { ForkPlugin, PluginContext, SessionTokens } from "./fork"
import type { IR } from "./ir"
import { LoomClient } from "./loom-client"
import { Outbox, Shipper, type OutboxRecord } from "./outbox"
import { writesOutside } from "./paths"
import { wrapSpawn as sandboxWrap } from "./sandbox"

export interface LoomPluginOptions extends Partial<GovernorOptions> {
  ir: IR
  workspace: string
  runDir: string
  fetch?: typeof fetch
  env?: Record<string, string | undefined>
  shipIntervalMs?: number
  /** Milliseconds per ttl second; tests shrink it. */
  ttlUnitMs?: number
  idlePollMs?: number
  /** Test seam: false leaves the parent's idle hook off, so the run's own end-of-run guard (run.ts) is what holds. */
  holdIdle?: boolean
  /** Called with each outbox line after it is written (the event log, --log). Never affects the run. */
  onRecord?: (record: OutboxRecord) => void
  /** A note for the event log only (never shipped): why the run's own bookkeeping decided something. */
  onNote?: (note: Record<string, unknown>) => void
  wrapSpawn?: (command: string[], workspace: string, opts?: { runDir?: string; extraWritable?: string[] }) => string[]
}

export interface Usage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
}

/** Loom reads usage as {input_tokens, output_tokens, total_tokens}: input counts cache reads and writes, output counts reasoning. */
export function usageOf(t: SessionTokens): Usage {
  const input = t.input + t.cache.read + t.cache.write
  const output = t.output + t.reasoning
  return { input_tokens: input, output_tokens: output, total_tokens: input + output }
}

export interface LoomRuntime {
  plugin: ForkPlugin
  governor: Governor
  outbox: Outbox
  shipper: Shipper
  /** Model calls let through so far. */
  modelCalls(): number
  /** Whether a child anywhere under `sessionID` is still running, one blocked on an escalation included. */
  liveChildren(sessionID: string): Promise<boolean>
  /** The directory spawned processes get as TMPDIR: inside the run dir, the only writable temp. */
  tmpDir: string
}

export function createLoomRuntime(opts: LoomPluginOptions): LoomRuntime {
  const { ir, workspace, runDir } = opts
  assertChildrenSupported(ir)
  const client = new LoomClient(ir.loom, opts.fetch, opts.env)
  const governor = new Governor(ir, client, { ...opts, workspace })
  const outbox = new Outbox(runDir)
  const shipper = new Shipper(runDir, (records) => client.observations(ir.loom.adapter, records))
  const tmpDir = join(runDir, "tmp")
  mkdirSync(tmpDir, { recursive: true })
  const wrap = opts.wrapSpawn ?? sandboxWrap
  let calls = 0
  const depths = new Map<string, number>()
  // Calls whose after-line is already written (a refusal writes its own). Only the gap between a call's
  // before-hook and its after-hook matters, so the set is bounded.
  const afterWritten = new BoundedSet<string>(4096)
  const markAfter = (key: string) => afterWritten.add(key)
  // Every session of this run that has asked for a model call: the budget is the whole tree's, not one session's.
  const treeSessions = new Set<string>()
  let tracker: ChildTracker | null = null

  const record = (key: string, tool: string, extra: Record<string, unknown>) => {
    const line: OutboxRecord = { key, type: "tool_call", at: new Date().toISOString(), tool, lease_id: ir.lease.id, ...extra }
    outbox.append(line)
    try {
      opts.onRecord?.(line)
    } catch {}
  }

  const plugin: ForkPlugin = {
    id: "loom-code",
    setup: async (ctx: PluginContext) => {
      // Depth under the root agent: a session's depth is its parent's plus one.
      const depthOf = async (sessionID: string): Promise<number> => {
        const known = depths.get(sessionID)
        if (known !== undefined) return known
        const info = await ctx.session.get({ sessionID })
        const depth = info.parentID ? (await depthOf(info.parentID)) + 1 : 0
        depths.set(sessionID, depth)
        return depth
      }

      tracker = new ChildTracker(ir, {
        get: (sessionID) => ctx.session.get({ sessionID }),
        interrupt: (sessionID) => ctx.session.interrupt({ sessionID, resume: false }),
        ttlUnitMs: opts.ttlUnitMs,
        onDrop: (childID, why) => {
          try {
            opts.onNote?.({ type: "child_dropped", session: childID, why })
          } catch {}
        },
        onTtl: (childID, alias, ttl) => {
          record(`${childID}:ttl`, SPAWN_TOOL, { input: { agent: alias, sessionID: childID }, outcome: { status: "cancelled", reason: `child ttl ${ttl}s elapsed` } })
        },
      })

      // Each declared child is an OpenCode subagent. `instructions` is appended to the fork's default
      // prompt. Its tools are the fork's own: what it may do is the rules at the veto, not an allow-list.
      // report_to_parent is hidden from every agent that is not a declared child.
      await ctx.agent.transform((editor) => {
        const aliases = Object.keys(ir.children.agents)
        for (const current of editor.list()) {
          if (aliases.includes(current.id)) continue
          editor.update(current.id, (a) => a.permissions.push({ action: REPORT_TOOL, resource: "*", effect: "deny" }))
        }
        for (const alias of aliases) {
          const child = ir.children.agents[alias]!
          editor.update(alias, (a) => {
            a.mode = "subagent"
            a.description = child.description
            if (child.instructions.length > 0) a.instructions = child.instructions.join("\n\n")
          })
        }
      })

      await ctx.tool.transform((editor) =>
        editor.add({
          name: REPORT_TOOL,
          description: "Send a message to the session that started you, now, without ending your work. Use it for a finding the parent should have before you finish.",
          input: { type: "object", properties: { message: { type: "string", description: "What the parent should know" } }, required: ["message"], additionalProperties: false },
          options: { codemode: false },
          execute: async (input: { message?: unknown }, context) => {
            const message = typeof input.message === "string" ? input.message : ""
            const info = await ctx.session.get({ sessionID: context.sessionID })
            if (!info.parentID) throw new Error(`${REPORT_TOOL} is for child agents: this session has no parent`)
            await ctx.session.synthetic({
              sessionID: info.parentID,
              text: `Message from your subagent ${context.agent} (session ${context.sessionID}):\n${message}`,
              description: `report from ${context.agent}`,
              delivery: "steer",
            })
            return { content: "delivered to the parent session" }
          },
        }),
      )

      await ctx.permission.hook("evaluate", async (e) => {
        if ((await governor.leaseDenial()) !== null) {
          e.effect = "deny"
          e.message = "loom: lease is not valid"
        } else if (e.effect === "ask") {
          e.effect = "deny"
          e.message = `loom: ${e.action} needs approval and OpenCode never prompts; Loom's escalation is the only door`
        }
      })

      await ctx.tool.hook("execute.before", async (e) => {
        const key = `${e.sessionID}:${e.id}`
        const input = typeof e.input === "object" && e.input !== null && !Array.isArray(e.input) ? (e.input as Record<string, unknown>) : { value: e.input }
        let depth: number
        try {
          depth = await depthOf(e.sessionID)
        } catch {
          depth = ir.children.max_depth + 1 // unknown lineage is treated as too deep
        }
        const refuse = (reason: string, v: { verdict: string; reason: string; released?: string }): never => {
          record(`${key}:before`, e.tool, { input, agent: { name: String(e.agent), depth }, verdict: v })
          record(`${key}:after`, e.tool, { outcome: { status: "refused", reason } })
          markAfter(key)
          throw new Error(`loom refused ${e.tool}: ${reason}`)
        }
        // File tools run in the fork's process, outside the OS sandbox: refuse a write outside the workspace here.
        const outside = writesOutside(workspace, e.tool, input)
        if (outside.length > 0) {
          const reason = `${e.tool} would write outside the workspace: ${outside.join(", ")}`
          refuse(reason, { verdict: "deny", reason })
        }
        // A new spawn takes one of the parent's max_children slots, reserved before the decision so
        // two spawns in one step cannot both pass. A follow-up to an existing child (sessionID) is not new.
        const spawn = e.tool === SPAWN_TOOL && !input.sessionID
        if (spawn && !(await tracker!.reserve(e.sessionID, key))) {
          const reason = `spawn would exceed children.max_children (${ir.children.max_children} live)`
          refuse(reason, { verdict: "deny", reason })
        }
        // The slot is kept only when the spawn runs; every other way out (a refusal, a throw, a failed
        // record) gives it back.
        let keepSlot = false
        try {
          let d: Decision
          try {
            d = await governor.decide(e.tool, input, { name: String(e.agent), depth }, key)
          } catch (error) {
            // Never refuse unrecorded: a decision that fails is a recorded deny.
            const reason = `decision failed: ${error instanceof Error ? error.message : String(error)}`
            return refuse(reason, { verdict: "deny", reason })
          }
          record(`${key}:before`, e.tool, { input, agent: { name: String(e.agent), depth }, verdict: { ...d.verdict, ...(d.released ? { released: d.released } : {}) } })
          if (!d.run) {
            record(`${key}:after`, e.tool, { outcome: { status: "refused", reason: d.verdict.reason } })
            markAfter(key)
            const why =
              d.released === "rejected" ? "rejected by Loom" : d.released === "timeout" ? "no release before the timeout" : d.released === "unreachable" ? "Loom could not be reached" : d.verdict.reason
            throw new Error(`loom refused ${e.tool}: ${why}`)
          }
          keepSlot = true
        } finally {
          if (spawn && !keepSlot) tracker!.release(e.sessionID, key)
        }
      })

      await ctx.tool.hook("execute.after", (e) => {
        const key = `${e.sessionID}:${e.id}`
        if (e.tool === SPAWN_TOOL) {
          const childID = e.status === "completed" ? e.result?.metadata?.sessionID : undefined
          const alias = typeof e.input === "object" && e.input !== null ? (e.input as { agent?: unknown }).agent : undefined
          if (typeof childID === "string" && typeof alias === "string") tracker!.started(e.sessionID, key, childID, alias)
          else tracker!.release(e.sessionID, key)
        }
        if (afterWritten.has(key)) return
        markAfter(key)
        record(`${key}:after`, e.tool, { outcome: e.status === "completed" ? { status: "completed" } : { status: "error", message: e.error?.message ?? "" } })
      })

      await ctx.session.hook("model.request", async (e) => {
        const denial = await governor.leaseDenial()
        if (denial) {
          e.refuse = { reason: `loom: ${denial}` }
          return
        }
        const { max_calls, max_tokens } = ir.budget
        treeSessions.add(e.sessionID)
        if (max_calls !== null && calls >= max_calls) {
          e.refuse = { reason: `loom: budget spent (max_calls ${max_calls})` }
          return
        }
        if (max_tokens !== null) {
          // The run tree's total (parent and every child), so a child cannot start from zero.
          let used = 0
          for (const id of treeSessions) used += usageOf((await ctx.session.get({ sessionID: id })).tokens).total_tokens
          if (used >= max_tokens) {
            e.refuse = { reason: `loom: budget spent (max_tokens ${max_tokens}, used ${used})` }
            return
          }
        }
        calls++
      })

      // A subagent runs in the background and wakes its parent when it goes idle, but `session.wait` (the
      // run's end) returns at the parent's first quiet moment, which would end the run under a working
      // child. So the parent's idle transition waits for its live children; their completion notices are
      // admitted meanwhile and run in the same execution (the hook's contract). The wait ends only when no
      // child is live: a lease check here once let a transient Loom read error end the run under a working
      // child. A dead lease needs no check: it refuses the child's model calls and escalation, so the child ends.
      if (opts.holdIdle !== false) {
        await ctx.session.hook("experimental.idle", async (e) => {
          while (governor.held() > 0 || (await tracker!.anyLive(e.sessionID))) await new Promise((r) => setTimeout(r, opts.idlePollMs ?? 25))
        })
      }

      await ctx.shell.hook("create.before", (e) => {
        // The fork spawns [shell, ...args(shell, command)]. Rewrite it to run the original argv under
        // the sandbox: a plain sh whose only job is to exec sandbox-exec; everything the command
        // does is inside the sandbox.
        const original = [e.shell, ...(e.shell.endsWith("zsh") ? ["+o", "nomatch", "-c", e.command] : ["-c", e.command])]
        // Only the TMPDIR under the run dir is writable: the outbox and the IR beside it are not.
        e.command = wrap(original, workspace, { extraWritable: [tmpDir] }).map(shellQuote).join(" ")
        e.shell = "/bin/sh"
        // The shell is untrusted: it gets no Loom token and no provider key (src/env.ts).
        scrubEnv(e.env, ir.loom.token_env)
        e.env.TMPDIR = tmpDir
      })

      shipper.start(opts.shipIntervalMs ?? 1000)
      void governor.start()
      return async () => {
        governor.close()
        tracker?.close()
        await shipper.stop()
        outbox.close()
      }
    },
  }
  return { plugin, governor, outbox, shipper, modelCalls: () => calls, liveChildren: async (id) => governor.held() > 0 || ((await tracker?.anyLive(id)) ?? false), tmpDir }
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}
