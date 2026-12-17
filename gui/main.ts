// The app's main-process entry: one Loom per saved project (src/app/manager.ts), served to the windows by project id.
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin/gui/main"
import { createManager } from "../src/app/manager"
import { rootOfBundle } from "../src/app/projects"
import { LoomCode } from "./contract"
import { Schema } from "./effect"

/** LOOM_CODE_BUNDLE and LOOM_CODE_WORKSPACE (optional: a project to add), LOOM_REPO, LOOM_CODE_BIN (dir with `loom-code` and `bun`), LOOM_CODE_STATE. */
export type Env = Record<string, string | undefined>

const Saved = Schema.Array(Schema.Struct({ id: Schema.String, root: Schema.String, bundle: Schema.String, children: Schema.Array(Schema.String), workspace: Schema.optional(Schema.String) }))

export function mainSetup(env: Env = process.env, extra: { python?: string[] } = {}): Plugin.MainSetup {
  return (ctx) => {
    const loomRepo = env.LOOM_REPO && resolve(env.LOOM_REPO)
    const state = resolve(env.LOOM_CODE_STATE ?? join(homedir(), ".loom-code"))
    const saved = ctx.storage.store("projects", { schema: Saved, initial: [] })
    let provider: { changed(): void } | null = null
    const manager = loomRepo
      ? createManager({
          loomRepo,
          stateDir: state,
          binDir: env.LOOM_CODE_BIN,
          root: env.LOOM_CODE_ROOT ?? process.cwd(),
          python: extra.python,
          saved: { get: () => saved.value.map((p) => ({ ...p, children: [...p.children] })), set: (p) => saved.set(p) },
          token: (id) => {
            const t = ctx.storage.store(`token:${id}`, { schema: Schema.String, initial: "" })
            return { get: () => t.value, set: (v) => t.set(v) }
          },
          onChange: () => provider?.changed(),
        })
      : null
    // `loom-code app <bundle> --workspace <dir>` adds (or selects) that project.
    if (manager && env.LOOM_CODE_BUNDLE && env.LOOM_CODE_WORKSPACE) {
      const bundle = resolve(env.LOOM_CODE_BUNDLE)
      void manager.add(rootOfBundle(bundle, env.LOOM_CODE_WORKSPACE), bundle, env.LOOM_CODE_WORKSPACE).catch((e) => ctx.log.write("error", "adding the launcher's project failed", { error: String(e) }))
    }
    ctx.onCleanup(() => manager?.stop())
    const need = () => {
      if (!manager) throw new Error("LOOM_REPO must be set (start the app with `loom-code app`)")
      return manager
    }
    const app = (project: string) => need().app(project)
    provider = ctx.provide(LoomCode, {
      state: () => ({ projects: manager?.state() ?? [] }),
      definition: (i) => app(i.project).definition(),
      run: (i) => app(i.project).run(i.text),
      add: (i) => app(i.project).add(i.text),
      drop: (i) => app(i.project).drop(i.key),
      approve: (i) => app(i.project).release(i.id, "approve"),
      reject: (i) => app(i.project).release(i.id, "reject"),
      view: (i) => app(i.project).view(i.leaseId),
      ledger: (i) => app(i.project).ledger(i.leaseId),
      readBundle: (i) => app(i.project).readBundle(),
      writeBundle: (i) => app(i.project).writeBundle(i.text),
      discover: async (i) => (await need().discover(i.root)).mains.map((m) => ({ file: m.file, name: m.name })),
      addProject: (i) => need().add(i.root, i.bundle),
      removeProject: (i) => need().remove(i.project),
    })
  }
}

// One bundle serves main and windows: `process` is read only when main runs, never at load (a window has none).
const main: Plugin.MainSetup = (ctx) => mainSetup()(ctx)
export default main
