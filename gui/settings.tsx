// What is not a chat: the New task dialog and the Loom page in Settings (bundle facts, tool rules, the bundle editor).
import { createSignal, For, Show, type Accessor } from "solid-js"
import { createKeyed, createLatest, type Live, type IpcClient } from "@opencode/plugin/gui"
import type { Ctx } from "./renderer"
import type { LoomCode, Project as ProjectSchema } from "./contract"
import { SecretNotice } from "./chat"
import { code, field, mono, muted, stack, tone } from "./style"
import { bundleFacts, needsApproval, toolRules } from "./view"

type Project = typeof ProjectSchema.Type
type Client = IpcClient<typeof LoomCode.spec>

export function NewTask(props: { ctx: Ctx; act: (f: (c: Client) => Promise<unknown>) => void; projects: readonly { id: string; name: string; busy: boolean }[]; close(): void }) {
  const { ctx } = props
  const [draft, setDraft] = createSignal("")
  const [project, setProject] = createSignal(props.projects[0]?.id ?? "")
  const busy = () => props.projects.find((p) => p.id === project())?.busy ?? false
  const submit = (andRun: boolean) => {
    const text = draft().trim()
    if (!text) return
    props.close()
    props.act((c) => (andRun ? c.run({ project: project(), text }) : c.add({ project: project(), text })))
  }
  return (
    <ctx.ui.Dialog
      title={ctx.t("newTask")}
      footer={
        <>
          <ctx.ui.Button icon="plus-small" disabled={!draft().trim() || !project()} onClick={() => submit(false)}>{ctx.t("addTask")}</ctx.ui.Button>
          <ctx.ui.Button variant="contrast" disabled={!draft().trim() || busy()} onClick={() => submit(true)}>{ctx.t("addAndRun")}</ctx.ui.Button>
        </>
      }
    >
      <Show when={props.projects.length > 1}>
        <select aria-label={ctx.t("chooseProject")} style={{ ...field, "margin-bottom": "8px" }} value={project()} onChange={(e) => setProject(e.currentTarget.value)}>
          <For each={props.projects}>{(p) => <option value={p.id}>{p.name}</option>}</For>
        </select>
      </Show>
      <textarea
        aria-label={ctx.t("newTask")}
        rows={5}
        autofocus
        style={{ ...field, resize: "vertical" }}
        placeholder={ctx.t("newTaskPlaceholder")}
        value={draft()}
        onInput={(e) => setDraft(e.currentTarget.value)}
      />
    </ctx.ui.Dialog>
  )
}

/** The server.add dialog: a project folder, its main bundles (auto-picked when there is one), then Loom starts for it. */
export function AddProject(props: { ctx: Ctx; loom: Accessor<Live<Client>>; close(): void }) {
  const { ctx } = props
  const [root, setRoot] = createSignal("")
  const [mains, setMains] = createSignal<readonly { file: string; name: string }[] | undefined>(undefined)
  const [error, setError] = createSignal("")
  const client = () => {
    const l = props.loom()
    return l.status === "active" ? l.value : undefined
  }
  const add = (bundle: string) =>
    client()
      ?.addProject({ root: root().trim(), bundle })
      .then(() => props.close(), (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  const find = () => {
    setError("")
    setMains(undefined)
    void client()
      ?.discover({ root: root().trim() })
      .then((m) => (m.length === 1 ? void add(m[0]!.file) : setMains(m)), (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }
  return (
    <ctx.ui.Dialog title={ctx.t("addProjectTitle")} footer={<ctx.ui.Button variant="contrast" disabled={!root().trim()} onClick={find}>{ctx.t("findBundles")}</ctx.ui.Button>}>
      <div style={stack()}>
        <input aria-label={ctx.t("projectPath")} autofocus style={field} placeholder={ctx.t("projectPathPlaceholder")} value={root()} onInput={(e) => setRoot(e.currentTarget.value)} onKeyDown={(e) => e.key === "Enter" && root().trim() && find()} />
        <Show when={error()}><pre style={{ ...code, color: tone("danger") }}>{error()}</pre></Show>
        <Show when={mains()}>
          {(m) => (
            <Show when={m().length > 0} fallback={<span style={muted}>{ctx.t("noBundles")}</span>}>
              <span style={muted}>{ctx.t("pickBundle")}</span>
              <For each={m()}>{(b) => <ctx.ui.Button onClick={() => void add(b.file)}>{b.name}</ctx.ui.Button>}</For>
            </Show>
          )}
        </Show>
      </div>
    </ctx.ui.Dialog>
  )
}

function ProjectSettings(props: { ctx: Ctx; loom: Accessor<Live<Client>>; project: Project; act: (f: (c: Client) => Promise<unknown>) => void }) {
  const { ctx } = props
  const { SettingsSection, SettingsRow, Button } = ctx.ui
  const id = props.project.id
  const [bundle, setBundle] = createSignal<string | undefined>(undefined)
  const [saved, setSaved] = createSignal("")
  const [message, setMessage] = createSignal<{ ok: boolean; text: string } | undefined>(undefined)
  // The bundle file once per provider generation (a save restarts Loom); the definition again after it.
  createKeyed(props.loom, (c) => void c.readBundle({ project: id }).then((t) => (setBundle(t), setSaved(t)), () => {}))
  const def = createLatest(props.loom, (c) => c.definition({ project: id }))
  const facts = () => bundleFacts(def.latest)
  const rules = () => toolRules(saved())
  return (
    <>
      <SettingsSection title={`${props.project.name}: ${ctx.t("bundleFile")}`}>
        <SettingsRow title={ctx.t("bundleFile")}><span style={mono}>{props.project.bundle}</span></SettingsRow>
        <For each={props.project.children}>{(c) => <SettingsRow title={ctx.t("childBundles")}><span style={mono}>{c}</span></SettingsRow>}</For>
        <Show when={facts().provider}><SettingsRow title={ctx.t("provider")}><span>{facts().provider}</span></SettingsRow></Show>
        <Show when={facts().model}><SettingsRow title={ctx.t("model")}><span style={mono}>{facts().model}</span></SettingsRow></Show>
        <Show when={facts().objectives.length > 0}><SettingsRow title={ctx.t("objectives")}><span>{facts().objectives.join(", ")}</span></SettingsRow></Show>
        <Show when={props.project.secret}>{(secret) => <div style={{ padding: "12px" }}><SecretNotice ctx={ctx} secret={secret()} /></div>}</Show>
      </SettingsSection>
      <Show when={facts().capabilities.length > 0}>
        <SettingsSection title={ctx.t("capabilities")}>
          <For each={facts().capabilities}>
            {(k) => (
              <SettingsRow title={<span style={mono}>{k.method}</span>}>
                <span style={{ ...muted, color: needsApproval(k.approval) ? tone("warning") : muted.color }}>{needsApproval(k.approval) ? ctx.t("needsApproval") : k.approval}</span>
              </SettingsRow>
            )}
          </For>
        </SettingsSection>
      </Show>
      <SettingsSection title={ctx.t("toolRules")} footer={rules().length === 0 ? <span style={muted}>{ctx.t("noRules")}</span> : undefined}>
        <For each={rules()}>
          {(r) => (
            <SettingsRow title={<span style={mono}>{r.when}</span>} description={r.reason}>
              <span style={{ ...muted, color: r.then === "deny" ? tone("danger") : tone("warning") }}>{ctx.t(r.then === "human" ? "toolRuleHuman" : r.then === "parent" ? "toolRuleParent" : "toolRuleDeny")}</span>
            </SettingsRow>
          )}
        </For>
      </SettingsSection>
      <SettingsSection title={ctx.t("editBundle")}>
        <div style={{ ...stack(), padding: "12px" }}>
          <textarea
            aria-label={ctx.t("editBundle")}
            spellcheck={false}
            style={{ ...field, ...mono, height: "320px", resize: "vertical", "white-space": "pre", "tab-size": "2" }}
            value={bundle() ?? ""}
            onInput={(e) => setBundle(e.currentTarget.value)}
          />
          <Show when={message()}>{(m) => <pre style={{ ...code, color: m().ok ? tone("success") : tone("danger") }}>{m().text}</pre>}</Show>
          <div style={{ display: "flex", "justify-content": "flex-end" }}>
            <Button
              variant="contrast"
              disabled={bundle() === saved()}
              onClick={() => {
                const text = bundle() ?? ""
                setMessage(undefined)
                props.act((c) => c.writeBundle({ project: id, text }).then((r) => (setMessage({ ok: r.ok, text: r.message }), r.ok && setSaved(text))))
              }}
            >
              {ctx.t("save")}
            </Button>
          </div>
        </div>
      </SettingsSection>
    </>
  )
}

export function LoomSettings(props: { ctx: Ctx; loom: Accessor<Live<Client>>; projects: () => readonly Project[]; act: (f: (c: Client) => Promise<unknown>) => void }) {
  const { ctx } = props
  return (
    <ctx.ui.SettingsLayout title={ctx.t("title")} description={ctx.t("bundleDescription")}>
      <Show when={props.projects().length > 0} fallback={<span style={muted}>{ctx.t("noProjects")}</span>}>
        <For each={props.projects()}>{(p) => <ProjectSettings ctx={ctx} loom={props.loom} project={p} act={props.act} />}</For>
      </Show>
    </ctx.ui.SettingsLayout>
  )
}
