// Builds `dist/gui-experimental.cjs` with the fork's own `gui()` vite plugin (Solid JSX, the modules the app provides
// kept external). Vite and the plugin come from the fork checkout (src/fork.ts: OPENCODE_FORK, default ../opencode).
import { resolve } from "node:path"
import { forkPath } from "../src/fork"

const root = resolve(import.meta.dir, "..")
const fork = forkPath()
const { build } = (await import(resolve(fork, "packages/plugin/node_modules/vite/dist/node/index.js"))) as { build(config: object): Promise<unknown> }
const { gui } = (await import(resolve(fork, "packages/plugin/src/gui/vite.ts"))) as typeof import("@opencode/plugin/gui/vite")

// `gui/effect.ts` re-exports the fork's `effect` so tsc and bun can resolve it; in the bundle it is the app's own `effect`.
const effectShim = {
  name: "loom-code-effect",
  enforce: "pre" as const,
  resolveId(source: string, importer?: string) {
    if (importer && /\/gui\/[^/]+$/.test(importer) && /^\.\/effect(\.ts)?$/.test(source)) return { id: "effect", external: true }
  },
}

await build({
  root,
  configFile: false,
  logLevel: "warn",
  plugins: [effectShim, ...gui({ entry: resolve(root, "gui/gui.tsx"), outFile: resolve(root, "dist/gui-experimental.cjs") })],
  resolve: { alias: {} },
})
console.log("built dist/gui-experimental.cjs")
