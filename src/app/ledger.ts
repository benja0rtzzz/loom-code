// A run's ledger: every tool call in order, from the run's outbox records as Loom stored them (observations of type
// `tool_call`: a `:before` line with the verdict, an `:after` line with the outcome). A held call's release is Loom's:
// the escalation's status, and the actor off the ledger's gate event (`validation_result.released_by`). Pure.
import { createHash } from "node:crypto"

export interface CallRecord { at?: string; key?: string; tool?: string; input?: unknown; agent?: { name?: string; depth?: number }; verdict?: { verdict?: string; reason?: string; released?: string }; outcome?: { status?: string; reason?: string; message?: string }; lease_id?: string }
export interface Release { action: "approve" | "reject"; actor: string; at: string }
export interface LedgerRow {
  key: string
  at: string
  tool: string
  agent: string
  inputJson: string
  verdict: "allow" | "refuse" | "held"
  reason: string
  /** A held call's release: pending until Loom's release lands; `actor`/`at` only when the stream told us. */
  release?: { status: "pending" | "approved" | "rejected" | "timeout" | "unreachable"; actor?: string; at?: string }
  outcome?: string
}

const bytes = (u: string) => Buffer.from(u.replace(/-/g, ""), "hex")
function uuid5(namespace: string, name: string): string {
  const h = createHash("sha1").update(bytes(namespace)).update(name).digest().subarray(0, 16)
  h[6] = (h[6]! & 0x0f) | 0x50
  h[8] = (h[8]! & 0x3f) | 0x80
  const x = h.toString("hex")
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}
const NAMESPACE_URL = "6ba7b811-9dad-11d1-80b4-00c04fd430c8"
/** The proposal Loom parked for a call (Loom: `delegated/escalation.py proposal_id_for`): uuid5 over `<lease>:<call key>`. */
export const proposalIdFor = (leaseId: string, callKey: string) => uuid5(uuid5(NAMESPACE_URL, "loom:delegated-escalation"), `${leaseId}:${callKey}`)

/** Whether a tool_call record belongs to the run: it names the lease, or (an older run) its key starts with the run's root session. */
export const belongsTo = (r: CallRecord, leaseId: string, session?: string) => (r.lease_id ? r.lease_id === leaseId : !!session && !!r.key?.startsWith(`${session}:`))

/** The calls of one run, in the order they were made; `releases` is proposal id -> release read off Loom's stream. */
export function ledgerRows(records: readonly CallRecord[], leaseId: string, session: string | undefined, releases: ReadonlyMap<string, Release>): LedgerRow[] {
  const own = records.filter((r) => typeof r.key === "string" && belongsTo(r, leaseId, session))
  const after = new Map(own.filter((r) => r.key!.endsWith(":after")).map((r) => [r.key!.slice(0, -6), r]))
  return own
    .filter((r) => r.key!.endsWith(":before"))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .map((b) => {
      const key = b.key!.slice(0, -7)
      const v = b.verdict?.verdict
      const out = after.get(key)?.outcome
      const refused = out?.status === "refused"
      const verdict = v === "auto" ? "allow" : v === "parent" || v === "human" ? "held" : "refuse"
      const row: LedgerRow = {
        key,
        at: String(b.at ?? ""),
        tool: String(b.tool ?? ""),
        agent: String(b.agent?.name ?? ""),
        inputJson: JSON.stringify(b.input ?? {}),
        verdict: verdict === "allow" && refused ? "refuse" : verdict,
        reason: String(b.verdict?.reason ?? out?.reason ?? ""),
        outcome: out?.status,
      }
      if (verdict === "held") {
        const released = b.verdict?.released
        const rel = releases.get(proposalIdFor(leaseId, key))
        row.release = {
          status: released === "approved" || released === "rejected" || released === "timeout" || released === "unreachable" ? released : rel ? (rel.action === "approve" ? "approved" : "rejected") : "pending",
          actor: rel?.actor,
          at: rel?.at,
        }
      }
      return row
    })
}

/** A gate event of Loom's stream (`validation_result.released_by`) as a release, when it is one. */
export function releaseOf(data: Record<string, any>): { proposalId: string; release: Release } | undefined {
  const v = data.validation_result
  if (!v || typeof v !== "object" || !v.released_by || !data.proposal_id) return undefined
  const action = v.release_action === "reject" ? "reject" : "approve"
  return { proposalId: String(data.proposal_id), release: { action, actor: String(v.released_by.id ?? ""), at: String(data.timestamp ?? "") } }
}
