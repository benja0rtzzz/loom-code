// Loom projects: a repo root and its main bundle. Bundles live in `<root>/loom/` (public); Loom's data and secrets
// live in `<root>/.loom/` (private), because each project's Loom runs with cwd = the root. Pure apart from the
// directory listing; the Python call that reads a bundle is injected (`Describe`) so tests need no Loom.
import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { basename, join, resolve } from "node:path"

export interface ProjectRecord { id: string; root: string; bundle: string }
/** What Loom's loader says of one bundle file (`loom_facts.py discover`); null when it does not accept the file. */
export interface Described { name: string; children: string[]; secret_ref: string | null }
export type Describe = (file: string) => Promise<Described | null>

export const projectId = (root: string, bundle: string) => createHash("sha1").update(`${resolve(root)}\0${resolve(bundle)}`).digest("hex").slice(0, 8)
export const projectRecord = (root: string, bundle: string): ProjectRecord => ({ id: projectId(root, bundle), root: resolve(root), bundle: resolve(bundle) })
/** A project's name: its folder, plus the bundle when the folder holds several. */
export const projectName = (p: Pick<ProjectRecord, "root" | "bundle">) => basename(p.root)

const yamlFiles = (dir: string): string[] =>
  !existsSync(dir)
    ? []
    : readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? yamlFiles(join(dir, e.name)) : /\.ya?ml$/i.test(e.name) ? [join(dir, e.name)] : []))

/** The bundles under `<root>/loom/` Loom accepts, split into main bundles (projects) and the children some main one names. */
export async function discoverBundles(root: string, describe: Describe) {
  const found = (await Promise.all(yamlFiles(join(resolve(root), "loom")).sort().map(async (file) => ({ file, d: await describe(file) })))).flatMap((x) => (x.d ? [{ file: x.file, d: x.d }] : []))
  const children = new Set(found.flatMap((x) => x.d.children))
  return {
    mains: found.filter((x) => !children.has(x.file)).map((x) => ({ file: x.file, name: x.d.name, children: x.d.children, secretRef: x.d.secret_ref })),
    children: found.filter((x) => children.has(x.file)).map((x) => ({ file: x.file, name: x.d.name })),
  }
}

/** The file Loom's default secret store keeps `vault://<ns>/<name>` in, under the project's own `.loom/`. */
export function secretFile(root: string, ref: string): string | undefined {
  const m = /^vault:\/\/([^/]+)\/([^/]+)$/.exec(ref)
  return m ? join(resolve(root), ".loom/secrets", m[1]!, m[2]!) : undefined
}

/** The model secret the bundle needs when the project's store lacks it: the ref and the one-time command (Loom: `python -m loom.secrets set`; the value is read from stdin, never shown here). */
export function missingSecret(root: string, loomRepo: string, ref: string | null | undefined, exists: (file: string) => boolean = existsSync) {
  if (!ref) return undefined
  const file = secretFile(root, ref)
  if (!file || exists(file)) return undefined
  return { ref, command: `cd ${shellWord(resolve(root))} && uv run --project ${shellWord(resolve(loomRepo))} python -m loom.secrets set ${ref}` }
}

const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** The project root of a bundle the launcher names: the folder holding its `loom/` folder, else the workspace it runs in. */
export const rootOfBundle = (bundle: string, workspace: string) => {
  const dir = resolve(bundle, "..")
  return basename(dir) === "loom" ? resolve(dir, "..") : resolve(workspace)
}
