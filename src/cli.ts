#!/usr/bin/env bun
// `loom-code run`: see README.md. One JSON line on stdout, exit 0 on success and 1 on failure.
import { parseArgs } from "node:util"
import { runApp } from "./launcher"
import { RunError, runTask, type RunOptions } from "./run"
import { viewRun } from "./view"

/** `--watch` takes an optional port, which parseArgs cannot: `--watch` alone becomes `--watch=0` (ephemeral). */
export function normalizeWatch(argv: string[], env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--watch") out.push(/^\d+$/.test(argv[i + 1] ?? "") ? `--watch=${argv[++i]}` : "--watch=0")
    else out.push(a)
  }
  // No Loom change is needed to watch a run Loom started: LOOM_CODE_WATCH=1 (or a port) does it.
  const fromEnv = env.LOOM_CODE_WATCH
  if (fromEnv && fromEnv !== "0" && !out.some((a) => a.startsWith("--watch"))) out.push(/^\d+$/.test(fromEnv) && fromEnv.length > 1 ? `--watch=${fromEnv}` : "--watch=0")
  return out
}

export async function main(argv: string[], extra: Partial<RunOptions> = {}): Promise<number> {
  let session: string | null = null
  try {
    const { positionals, values } = parseArgs({
      args: normalizeWatch(argv),
      allowPositionals: true,
      options: { loom: { type: "string" }, ir: { type: "string" }, task: { type: "string" }, workspace: { type: "string" }, "run-dir": { type: "string" }, session: { type: "string" }, watch: { type: "string" }, log: { type: "string" } },
    })
    if (positionals[0] === "app") {
      if (positionals.length > 2 || (positionals.length === 2) !== !!values.workspace) throw new RunError("usage: loom-code app [<bundle.yaml> --workspace <git worktree>] [--loom <loom checkout>]")
      return await runApp({ bundle: positionals[1], workspace: values.workspace, loom: values.loom })
    }
    if (positionals[0] === "view") {
      if (positionals.length !== 2) throw new RunError("usage: loom-code view <run-dir>")
      return await viewRun(positionals[1]!)
    }
    if (positionals[0] !== "run" || positionals.length !== 1) throw new RunError("usage: loom-code run --ir <ir.json> --task <text> --workspace <git worktree> --run-dir <dir> [--session <id>] [--watch [port]] [--log <file>]")
    for (const need of ["ir", "task", "workspace", "run-dir"] as const) if (!values[need]) throw new RunError(`missing --${need}`)
    session = values.session ?? null
    const result = await runTask({ irPath: values.ir!, task: values.task!, workspace: values.workspace!, runDir: values["run-dir"]!, session: session ?? undefined, watch: values.watch === undefined ? undefined : Number(values.watch), logPath: values.log, ...extra })
    console.log(JSON.stringify(result))
    return 0
  } catch (error) {
    if (error instanceof RunError && error.session) session = error.session
    console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), session }))
    return 1
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
