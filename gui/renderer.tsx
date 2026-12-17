// The window entry. Every task is a chat: each run is an OpenCode `Server` whose session opens in OpenCode's own view
// (live while it runs, a read-only transcript once it ended); queued tasks are listed too. Around the chat: the held
// calls and the run's status above the composer, a mark in the header, a /task slash command, and a Loom page in Settings.
import { Command, ComposerPill, createKeyed, createLatest, MenuItem, Panel, Server, SettingsPage, Slot, TitlebarItem, type Plugin } from "@opencode/plugin/gui"
import { HeaderMark, HeldMenu, Ledger, NoticeLine, ProjectRow, QueuedCover, StatusMenu, statusView } from "./chat"
import { LoomCode } from "./contract"
import type definition from "./index"
import type { ServerRow } from "@opencode/plugin/gui"
import { AddProject, LoomSettings, NewTask } from "./settings"
import { chatEntries, freshNotices, groupOf, heldFor, leaseOf, noticeOfLease, projectEntryId, projectOfLease, runHolding, serverKeyOf } from "./view"

export type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

/** How many finished runs keep a read-only viewer ready without being asked. */
const RECENT = 3

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const loom = ctx.use(LoomCode)
  const client = () => {
    const live = loom()
    return live.status === "active" ? live.value : undefined
  }
  const projects = () => client()?.state()?.projects ?? []
  const act = (f: (c: NonNullable<ReturnType<typeof client>>) => Promise<unknown>) => {
    const c = client()
    if (!c) return void ctx.toast.show({ title: ctx.t("unavailable"), variant: "error" })
    f(c).catch((e: unknown) => ctx.toast.show({ title: e instanceof Error ? e.message : String(e), variant: "error" }))
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  // Every project is a server entry (listed in Settings, not a chat); its tasks are chats: a run is a server (ready while it, or
  // its read-only viewer, serves); a queued task is listed, not ready. `groupOf` nests a project's chats under its row.
  ctx.add(Server, () => ({
    ready: true,
    entries: projects().flatMap((p) => [
      {
        id: projectEntryId(p.id),
        name: p.name,
        label: ctx.t("run.server"),
        state: p.secret ? ("auth" as const) : p.status === "failed" ? ("failed" as const) : p.status === "starting" ? ("starting" as const) : ("stopped" as const),
        listed: false,
        remove: async () => void (await client()?.removeProject({ project: p.id })),
        row: (row: ServerRow) => <ProjectRow ctx={ctx} row={row} p={p} />,
      },
      ...chatEntries(p, p.id).map((e) => ({
        id: e.id,
        name: e.name,
        label: ctx.t(e.kind === "queued" ? "queuedLabel" : "run.server"),
        state: e.url ? ("ready" as const) : ("stopped" as const),
        http: e.url ? { url: e.url, password: e.password } : undefined,
        ...groupOf(p),
        // An ended run's chat starts its read-only viewer when opened, once, on demand.
        connect: async () => {
          const leaseId = e.leaseId
          // A queued task has no run: Home's click opens its cover (Run / Drop) as a tab on this not-ready server.
          if (e.kind === "queued") {
            ctx.tabs.open({ server: `${ctx.id}:${e.id}`, id: e.id }, { focus: true })
            return false
          }
          if (!leaseId) return false
          const c = client()
          if (!c) return false
          await c.view({ project: p.id, leaseId })
          for (let i = 0; i < 50; i++) {
            if (projects().find((x) => x.id === p.id)?.runs.find((r) => r.leaseId === leaseId)?.url) return true
            await sleep(100)
          }
          return false
        },
        cover: e.kind === "queued" ? () => <QueuedCover ctx={ctx} secret={p.secret} notice={p.notice} canRun={p.status === "ready" && !p.busy} run={() => act((c) => c.run({ project: p.id }))} drop={() => act((c) => c.drop({ project: p.id, key: e.key! }))} /> : undefined,
      })),
    ]),
  }))

  // A failed cycle toasts once per new notice text (a cleared notice forgets it, so the same error on the next run toasts again).
  const toasted = new Map<string, string>()
  createKeyed(
    () => projects().map((p) => `${p.id}\n${p.notice ?? ""}`).join("\u0000"),
    () => {
      for (const text of freshNotices(toasted, projects())) ctx.toast.show({ title: text, variant: "error" })
    },
  )

  // When a run starts, open its chat (the person watches it without asking).
  const opened = new Set<string>()
  createKeyed(
    () => projects().flatMap((p) => p.runs).filter((r) => r.ready && r.session && !r.ended).map((r) => `${r.leaseId}\n${r.session}`).join("\u0000"),
    (key) => {
      for (const item of key.split("\u0000")) {
        const [lease, session] = item.split("\n")
        if (!lease || !session || opened.has(lease)) continue
        opened.add(lease)
        ctx.tabs.open({ server: `${ctx.id}:${lease}`, id: session }, { focus: true })
      }
    },
  )

  // The host lists a chat in the sidebar, and opens it, only while its server is ready: the newest finished runs get their
  // read-only viewer started (a viewer is a process, so not every old run); an older one starts on demand (`connect`).
  const viewing = new Set<string>()
  createKeyed(
    () => projects().flatMap((p) => p.tasks.filter((t) => t.state === "done" && t.leaseId).slice(-RECENT).map((t) => `${p.id}:${t.leaseId}`)).join("\n"),
    (key) => {
      for (const item of key.split("\n")) {
        const [project, leaseId] = item.split(":")
        if (!project || !leaseId || viewing.has(leaseId) || projects().some((p) => p.runs.some((r) => r.leaseId === leaseId && r.url))) continue
        viewing.add(leaseId)
        act((c) => c.view({ project, leaseId }))
      }
    },
  )

  const leaseOfSession = (input: { session: { server: { id: string } } }) => leaseOf(input.session.server.id, ctx.id)

  // Calls held for approval, above the composer of a run's chat. Approve and Reject go through Loom, never OpenCode's own prompt.
  ctx.add(ComposerPill, {
    id: "held",
    order: 0,
    show: (input) => {
      const lease = leaseOfSession(input)
      const s = lease ? projectOfLease(projects(), lease) : undefined
      const n = lease && s ? heldFor(s.held, s.runs, lease).length : 0
      return n > 0 ? { label: ctx.t("heldPill", { count: n }), icon: "warning", tone: "warning", title: ctx.t("heldTitle") } : undefined
    },
    menu: (input) => {
      const lease = leaseOfSession(input)
      const project = () => (lease ? projectOfLease(projects(), lease) : undefined)
      return (
        <HeldMenu
          ctx={ctx}
          held={(() => {
            const s = project()
            return lease && s ? heldFor(s.held, s.runs, lease) : []
          })()}
          release={(id, verb) => act((c) => (verb === "approve" ? c.approve({ project: project()!.id, id }) : c.reject({ project: project()!.id, id })))}
          close={input.close}
        />
      )
    },
  })

  // The run's Loom status: Running / Succeeded / Failed with tokens; its popover has the outcome, error and model calls.
  const statusOf = (input: { session: { server: { id: string } } }) => {
    const lease = leaseOfSession(input)
    const s = lease ? projectOfLease(projects(), lease) : undefined
    return lease && s ? statusView(ctx, s, lease) : undefined
  }
  ctx.add(ComposerPill, {
    id: "status",
    order: 1,
    show: (input) => {
      const st = statusOf(input)
      return st ? { label: st.text, icon: st.icon, tone: st.tone, title: ctx.t("statusTitle") } : undefined
    },
    menu: (input) => {
      const st = statusOf(input)
      return st ? <StatusMenu ctx={ctx} status={st} /> : <span />
    },
  })
  ctx.add(ComposerPill, {
    id: "readonly",
    order: 2,
    show: (input) => (statusOf(input)?.readOnly ? { label: ctx.t("readOnly"), icon: "lock", title: ctx.t("readOnlyHint") } : undefined),
    menu: () => <span style={{ padding: "8px", "font-size": "12px", color: "var(--v2-text-text-muted)" }}>{ctx.t("readOnlyHint")}</span>,
  })

  ctx.add(Slot, {
    at: "session.header",
    render: (input) => {
      const st = () => statusOf({ session: input.session })
      const notice = () => {
        const lease = leaseOfSession(input)
        return lease ? noticeOfLease(projects(), lease) : undefined
      }
      return (
        <>
          {st() && <HeaderMark ctx={ctx} status={st()!} compact={input.compact} />}
          {notice() && !input.compact && <NoticeLine ctx={ctx} notice={notice()!} />}
        </>
      )
    },
  })

  // New task without a drawer: /task <text> in any composer, and the palette.
  const newTask = () => ctx.dialogs.open((dialog) => <NewTask ctx={ctx} act={act} projects={projects()} close={dialog.close} />)
  ctx.add(Command, {
    id: "task",
    get title() {
      return ctx.t("newTaskTitle")
    },
    get description() {
      return ctx.t("slashHint")
    },
    keywords: "loom task add",
    slash: { name: "task", arguments: true },
    run: (input) => {
      const text = input?.trim()
      const project = projects()[0]
      if (text && project) act((c) => c.run({ project: project.id, text }))
      else void newTask()
    },
  })
  ctx.add(Command, {
    id: "run",
    get title() {
      return ctx.t("runTaskTitle")
    },
    keywords: "loom cycle next",
    run: () => {
      const project = projects().find((p) => p.status === "ready" && !p.busy)
      if (project) act((c) => c.run({ project: project.id }))
    },
  })

  // A project is added from OpenCode's Add server menu; a queued task's row (the host ignores a click on a not-ready row) runs or drops it.
  ctx.add(MenuItem, { menu: "server.add", id: "add-project", get title() { return ctx.t("addProject") }, run: () => void ctx.dialogs.open((dialog) => <AddProject ctx={ctx} loom={loom} close={dialog.close} />) })
  const queued = (server: string) => {
    const k = serverKeyOf(server, ctx.id)
    return k?.kind === "queued" ? k : undefined
  }
  ctx.add(MenuItem, { menu: "server.row", id: "run-task", get title() { return ctx.t("runNext") }, when: (s) => !!queued(s), run: (s) => act((c) => c.run({ project: queued(s)!.project })) })
  ctx.add(MenuItem, { menu: "server.row", id: "drop-task", get title() { return ctx.t("dropTask") }, when: (s) => !!queued(s), run: (s) => act((c) => c.drop({ project: queued(s)!.project, key: queued(s)!.key })) })

  // The run's Ledger: every tool call in order from Loom's own records, with the verdict and who released a held call.
  const ledgerTab = { id: "ledger", get title() { return ctx.t("ledger") }, pinned: true, closable: false as const, draggable: false }
  ctx.add(Panel, {
    id: "ledger",
    region: "side",
    list: (input) => (leaseOfSession(input) ? [ledgerTab] : []),
    render: (props) => {
      const key = () => {
        const lease = leaseOfSession(props)
        const p = lease ? projectOfLease(projects(), lease) : undefined
        return lease && p ? `${p.id}\n${lease}\n${p.ledgerRev}` : ""
      }
      const rows = createLatest(key, async (k) => {
        const [project, leaseId] = k.split("\n")
        const c = client()
        return project && leaseId && c ? c.ledger({ project, leaseId }) : undefined
      })
      return <Ledger ctx={ctx} rows={rows.latest} />
    },
  })

  ctx.add(SettingsPage, {
    id: "loom",
    icon: "task",
    get title() {
      return ctx.t("title")
    },
    render: () => <LoomSettings ctx={ctx} loom={loom} projects={projects} act={act} />,
  })

  // Only while calls are held anywhere: a pill that opens the chat of the run holding them.
  ctx.add(TitlebarItem, () => {
    const holding = projects().filter((p) => p.held.length > 0)
    const count = holding.reduce((n, p) => n + p.held.length, 0)
    if (count === 0) return undefined
    const p = holding[0]!
    const run = runHolding(p.held, p.runs)
    return {
      id: "held",
      label: ctx.t("heldPill", { count }),
      title: ctx.t("heldTitle"),
      icon: "warning" as const,
      run: run?.session ? () => ctx.tabs.open({ server: `${ctx.id}:${run.leaseId}`, id: run.session! }, { focus: true }) : undefined,
    }
  })
}

export default setup
