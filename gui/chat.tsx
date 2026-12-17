// The Loom parts of a run's chat: the held calls above the composer (Approve / Reject through Loom), the status popover,
// the header mark, and the cover of a queued task.
import { createSignal, For, Show, type JSX } from "solid-js"
import type { ServerRow } from "@opencode/plugin/gui"
import type { Ctx } from "./renderer"
import type { LedgerRow, Project } from "./contract"
import { code, mono, muted, row, stack, tone } from "./style"
import { heldTarget, ledgerLine, noticeLine, prettyJson, runStatus } from "./view"

type S = typeof Project.Type
type Held = S["held"][number]
const num = new Intl.NumberFormat()

export const statusView = (ctx: Ctx, s: S, leaseId: string) => {
  const st = runStatus(s, leaseId)
  if (!st) return undefined
  const label = ctx.t(st.state === "running" ? "running" : st.state === "failure" ? "failure" : st.state === "success" ? "success" : "readOnly")
  const icon = st.state === "failure" ? ("circle-x" as const) : st.state === "success" ? ("circle-check" as const) : ("clock" as const)
  const toneOf = st.state === "failure" ? ("danger" as const) : st.state === "success" ? ("success" as const) : undefined
  return { ...st, label, icon, tone: toneOf, text: st.tokens > 0 ? `${label} · ${ctx.t("tokensTotal", { total: num.format(st.tokens) })}` : label }
}

function HeldCall(props: { ctx: Ctx; h: Held; release(verb: "approve" | "reject"): void }) {
  const { ctx, h } = props
  const [open, setOpen] = createSignal(false)
  const target = () => heldTarget(h.inputJson)
  return (
    <div style={{ ...stack(), padding: "8px 4px", "border-bottom": "1px solid var(--v2-border-border-muted)" }}>
      <div style={{ ...row, "justify-content": "flex-start", "flex-wrap": "wrap" }}>
        <ctx.ui.Icon name="warning" size="small" />
        <strong style={mono}>{h.tool}</strong>
        <Show when={h.agent}><span style={muted}>{h.agent}</span></Show>
      </div>
      <Show when={h.reason}><div style={{ "word-break": "break-word" }}>{h.reason}</div></Show>
      <Show when={target()}>
        <div style={{ ...row, "justify-content": "flex-start", "align-items": "baseline" }}>
          <span style={muted}>{ctx.t("heldTarget")}</span>
          <span style={{ ...mono, "word-break": "break-all" }}>{target()}</span>
        </div>
      </Show>
      <div style={stack("4px")}>
        <pre style={{ ...code, "white-space": "pre-wrap", "word-break": "break-all", ...(open() ? {} : { "max-height": "56px", overflow: "hidden" }) }}>{prettyJson(h.inputJson)}</pre>
        <a href="#" style={{ ...muted, "text-decoration": "underline" }} onClick={(e) => (e.preventDefault(), setOpen(!open()))}>{open() ? ctx.t("less") : ctx.t("more")}</a>
      </div>
      <div style={{ ...row, "justify-content": "flex-end" }}>
        <ctx.ui.Button variant="danger" size="small" onClick={() => props.release("reject")}>{ctx.t("reject")}</ctx.ui.Button>
        <ctx.ui.Button variant="contrast" size="small" icon="check" onClick={() => props.release("approve")}>{ctx.t("approve")}</ctx.ui.Button>
      </div>
    </div>
  )
}

// Fills the host's popup (narrower than 420px on a small window); a fixed width spilled past its card.
const popover: JSX.CSSProperties = { ...stack("4px"), width: "420px", "max-width": "100%", "box-sizing": "border-box", "min-width": "0", "max-height": "60vh", overflow: "auto", padding: "8px", "font-size": "13px", color: "var(--v2-text-text-base)" }

export function HeldMenu(props: { ctx: Ctx; held: readonly Held[]; release(id: string, verb: "approve" | "reject"): void; close(): void }) {
  return (
    <div style={popover}>
      <For each={props.held}>
        {(h) => (
          <HeldCall
            ctx={props.ctx}
            h={h}
            release={(verb) => {
              props.release(h.id, verb)
              if (props.held.length <= 1) props.close()
            }}
          />
        )}
      </For>
    </div>
  )
}

export function StatusMenu(props: { ctx: Ctx; status: NonNullable<ReturnType<typeof statusView>> }) {
  const { ctx } = props
  const st = () => props.status
  return (
    <div style={popover}>
      <div style={row}>
        <span style={muted}>{ctx.t("outcome")}</span>
        <span style={{ color: st().tone ? tone(st().tone!) : undefined }}>{st().label}</span>
      </div>
      <Show when={st().error}>
        <div style={stack("2px")}>
          <span style={muted}>{ctx.t("error")}</span>
          <pre style={{ ...code, color: tone("danger") }}>{st().error}</pre>
        </div>
      </Show>
      <Show when={st().calls && st().calls!.count > 0}>
        <div style={stack("2px")}>
          <span>{ctx.t("callsSummary", { count: st().calls!.count, input: num.format(st().calls!.input), output: num.format(st().calls!.output) })}</span>
          <For each={st().calls!.calls}>
            {(k) => (
              <div style={{ ...row, ...muted }}>
                <span style={{ ...mono, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{k.model}</span>
                <span>{ctx.t("tokens", { input: num.format(k.inputTokens), output: num.format(k.outputTokens) })}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={st().readOnly}><span style={muted}>{ctx.t("readOnlyHint")}</span></Show>
    </div>
  )
}

/** The compact Loom mark in a run chat's header: state and tokens (state only when the header is tight). */
export function HeaderMark(props: { ctx: Ctx; status: NonNullable<ReturnType<typeof statusView>>; compact: boolean }) {
  const st = () => props.status
  return (
    <span style={{ display: "inline-flex", gap: "6px", "align-items": "center", color: st().tone ? tone(st().tone!) : "var(--v2-text-text-muted)", "font-size": "12px", "white-space": "nowrap" }} title={st().text}>
      <props.ctx.ui.Icon name={st().icon} size="small" />
      <span>Loom</span>
      <Show when={!props.compact}><span style={{ color: "var(--v2-text-text-muted)" }}>{st().text}</span></Show>
    </span>
  )
}

/** The one-time command that stores the project's model key: shown plainly, run by the person (the key is never typed here). */
export function SecretNotice(props: { ctx: Ctx; secret: NonNullable<S["secret"]> }) {
  return (
    <div style={{ ...stack("4px"), "text-align": "left" }}>
      <span style={{ color: tone("warning") }}>{props.ctx.t("secretMissing")}</span>
      <pre style={{ ...code, "user-select": "all" }}>{props.secret.command}</pre>
    </div>
  )
}

/** A failed cycle's message as one short error line (the whole text on hover). */
export function NoticeLine(props: { ctx: Ctx; notice: string }) {
  return (
    <span style={{ display: "inline-flex", gap: "6px", "align-items": "center", color: tone("danger"), "font-size": "12px", "max-width": "100%", "word-break": "break-word" }} title={props.notice} role="alert">
      <props.ctx.ui.Icon name="circle-x" size="small" />
      <span>{noticeLine(props.notice)}</span>
    </span>
  )
}

export function QueuedCover(props: { ctx: Ctx; secret?: S["secret"]; notice?: string; canRun: boolean; run(): void; drop(): void }) {
  const { ctx } = props
  return (
    <div style={{ ...stack("12px"), height: "100%", "align-items": "center", "justify-content": "center", padding: "24px", "text-align": "center", background: "var(--v2-background-bg-base)", color: "var(--v2-text-text-base)" }}>
      <ctx.ui.Icon name="clock" size="large" />
      <span style={{ "max-width": "360px" }}>{ctx.t("queuedCover")}</span>
      <Show when={props.secret}>{(secret) => <SecretNotice ctx={ctx} secret={secret()} />}</Show>
      <Show when={props.notice}>{(n) => <NoticeLine ctx={ctx} notice={n()} />}</Show>
      <ctx.ui.Button variant="contrast" icon="enter" disabled={!props.canRun} onClick={props.run}>{ctx.t("runNext")}</ctx.ui.Button>
      <ctx.ui.Button variant="ghost" icon="trash" onClick={props.drop}>{ctx.t("dropTask")}</ctx.ui.Button>
    </div>
  )
}

const releaseText = (ctx: Ctx, r: { status: string; actor?: string; at?: string }) =>
  r.status === "pending" ? ctx.t("ledgerWaiting") : r.status === "timeout" ? ctx.t("ledgerTimeout") : r.status === "unreachable" ? ctx.t("ledgerUnreachable") : [ctx.t(r.status === "approved" ? "ledgerApproved" : "ledgerRejected"), r.actor && ctx.t("ledgerBy", { actor: r.actor }), r.at?.slice(0, 19).replace("T", " ")].filter(Boolean).join(" ")

const verdictTone = { allow: "success", refuse: "danger", held: "warning" } as const

/** The Ledger tab of a run's chat: every tool call in order, with its verdict and, for a held call, who released it. */
export function Ledger(props: { ctx: Ctx; rows: readonly (typeof LedgerRow.Type)[] | undefined; error?: string }) {
  const { ctx } = props
  const lines = () => (props.rows ?? []).map(ledgerLine)
  return (
    <div style={{ ...stack("0"), padding: "8px", "font-size": "13px", color: "var(--v2-text-text-base)", overflow: "auto", height: "100%" }}>
      <Show when={props.error}><span style={{ color: tone("danger") }}>{props.error}</span></Show>
      <Show when={props.rows && lines().length === 0}><span style={muted}>{ctx.t("ledgerEmpty")}</span></Show>
      <For each={lines()}>
        {(l) => (
          <div style={{ ...stack("2px"), padding: "6px 4px", "border-bottom": "1px solid var(--v2-border-border-muted)" }}>
            <div style={{ ...row, "justify-content": "flex-start", "flex-wrap": "wrap" }}>
              <strong style={mono}>{l.tool}</strong>
              <span style={{ color: tone(verdictTone[l.verdict]) }}>{ctx.t(l.verdict === "allow" ? "ledgerAllow" : l.verdict === "refuse" ? "ledgerRefuse" : "ledgerHeld")}</span>
              <span style={muted}>{l.at}</span>
            </div>
            <Show when={l.target}><span style={{ ...mono, "word-break": "break-all" }}>{l.target}</span></Show>
            <Show when={l.verdict !== "allow" && l.reason}><span style={muted}>{l.reason}</span></Show>
            <Show when={l.release}>{(r) => <span style={{ color: tone(r().tone) }}>{releaseText(ctx, r())}</span>}</Show>
          </div>
        )}
      </For>
    </div>
  )
}

/** A project's row in Settings' server list: its folder, Loom's state, and, when the model key is missing, the command that stores it. */
export function ProjectRow(props: { ctx: Ctx; row: ServerRow; p: S }) {
  const { ctx } = props
  const p = () => props.p
  const status = () => (p().status === "failed" ? p().reason : p().status === "starting" ? ctx.t("projectStarting") : ctx.t("projectReady"))
  return (
    <div style={{ ...stack("6px"), padding: "8px 0" }}>
      <div style={row}>
        <div style={{ ...row, "justify-content": "flex-start" }}>
          <props.row.Indicator health={{ healthy: p().status === "ready" }} connecting={p().status === "starting"} auth={!!p().secret} />
          <strong>{p().name}</strong>
          <span style={muted}>{status()}</span>
        </div>
        <ctx.ui.Menu label={ctx.t("title")} items={[{ label: ctx.t("removeProject"), icon: "trash", onSelect: () => void props.row.remove() }]} />
      </div>
      <span style={{ ...mono, ...muted, "word-break": "break-all" }}>{p().root}</span>
      <Show when={p().secret}>{(secret) => <SecretNotice ctx={ctx} secret={secret()} />}</Show>
    </div>
  )
}
