// The Loom projects of the app: one Loom process per project (`createApp`, cwd = the project root so its store and secrets are
// the project's own `.loom/`), the saved list of them, and the calls of the window routed to one by project id.
import { join, resolve } from "node:path"
import { createApp, type App, type AppState } from "./app"
import { describeBundle } from "./loom"
import { discoverBundles, projectName, projectRecord, type Describe, type ProjectRecord } from "./projects"

export interface SavedProject extends ProjectRecord {
  /** The child bundles the main bundle names, shown under it read-only. */
  children: string[]
  /** Where runs write when it is not the project root (the launcher's `--workspace`). */
  workspace?: string
}
export type ProjectState = AppState & { id: string; name: string; root: string; children: string[] }

export interface ManagerOptions {
  loomRepo: string
  /** Where each project's Loom log goes. */
  stateDir: string
  binDir?: string
  /** The loom-code checkout (`src/app/loom_facts.py`). */
  root: string
  python?: string[]
  saved: { get(): readonly SavedProject[]; set(projects: SavedProject[]): void }
  token(projectId: string): { get(): string; set(token: string): void }
  onChange(): void
  /** Test seam: how a bundle file is read. */
  describe?: Describe
  create?: typeof createApp
}

export function createManager(o: ManagerOptions) {
  const apps = new Map<string, App>()
  const create = o.create ?? createApp
  const describeIn = (root: string): Describe => (file) => (o.describe ? o.describe(file) : describeBundle(o, file, root))

  const start = (p: SavedProject) => {
    if (apps.has(p.id)) return
    apps.set(
      p.id,
      create({
        bundle: p.bundle,
        workspace: p.workspace ?? p.root,
        loomRepo: o.loomRepo,
        cwd: p.root,
        binDir: o.binDir,
        logPath: join(o.stateDir, `loom-${p.id}.log`),
        root: o.root,
        python: o.python,
        token: o.token(p.id),
        onChange: o.onChange,
      }),
    )
  }
  const app = (id: string) => {
    const a = apps.get(id)
    if (!a) throw new Error(`no such project: ${id}`)
    return a
  }
  for (const p of o.saved.get()) start(p)

  return {
    app,
    state(): ProjectState[] {
      return o.saved.get().flatMap((p) => {
        const a = apps.get(p.id)
        return a ? [{ ...a.state(), id: p.id, name: projectName(p), root: p.root, children: p.children }] : []
      })
    },
    /** The main bundles Loom accepts under `<root>/loom/`, and the children they name. */
    discover: (root: string) => discoverBundles(resolve(root), describeIn(resolve(root))),
    /** Saves the project (once per root and bundle) and starts its Loom. */
    async add(root: string, bundle: string, workspace?: string): Promise<string> {
      const rec = projectRecord(root, bundle)
      // A bundle the launcher named may sit outside `<root>/loom/`: Loom's loader is the only test it must pass.
      const d = await describeIn(rec.root)(rec.bundle)
      if (!d) throw new Error(`Loom does not accept ${rec.bundle}`)
      const found = { children: d.children }
      const saved = [...o.saved.get()]
      const i = saved.findIndex((p) => p.id === rec.id)
      const next: SavedProject = { ...rec, children: found.children, ...(workspace ? { workspace: resolve(workspace) } : {}) }
      if (i >= 0) saved[i] = next
      else saved.push(next)
      o.saved.set(saved)
      start(next)
      o.onChange()
      return rec.id
    },
    async remove(id: string): Promise<void> {
      o.saved.set(o.saved.get().filter((p) => p.id !== id))
      const a = apps.get(id)
      apps.delete(id)
      await a?.stop()
      o.onChange()
    },
    async stop() {
      await Promise.all([...apps.values()].map((a) => a.stop()))
    },
  }
}
