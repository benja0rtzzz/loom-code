// The Ipc between the app's main entry (Loom in the background) and its windows. Plugin id = package name `loom-code`.
import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "./effect"

const Usage = Schema.Struct({ input_tokens: Schema.optional(Schema.Number), output_tokens: Schema.optional(Schema.Number), total_tokens: Schema.optional(Schema.Number) })
export const TaskView = Schema.Struct({
  key: Schema.String,
  text: Schema.String,
  state: Schema.Literals(["queued", "running", "done"]),
  outcome: Schema.optional(Schema.Literals(["success", "failure"])),
  session: Schema.optional(Schema.String),
  leaseId: Schema.optional(Schema.String),
  usage: Schema.optional(Usage),
  error: Schema.optional(Schema.String),
})
const Held = Schema.Struct({ parkedAt: Schema.optional(Schema.String), id: Schema.String, method: Schema.String, tool: Schema.String, inputJson: Schema.String, agent: Schema.String, reason: Schema.String, leaseId: Schema.optional(Schema.String) })
const Run = Schema.Struct({ leaseId: Schema.String, name: Schema.String, live: Schema.Boolean, ready: Schema.Boolean, url: Schema.optional(Schema.String), password: Schema.optional(Schema.String), session: Schema.optional(Schema.String), ended: Schema.optional(Schema.Boolean) })
const Call = Schema.Struct({ task: Schema.String, cycle: Schema.String, model: Schema.String, inputTokens: Schema.Number, outputTokens: Schema.Number })

const Secret = Schema.Struct({ ref: Schema.String, command: Schema.String })
export const LedgerRow = Schema.Struct({
  key: Schema.String,
  at: Schema.String,
  tool: Schema.String,
  agent: Schema.String,
  inputJson: Schema.String,
  verdict: Schema.Literals(["allow", "refuse", "held"]),
  reason: Schema.String,
  release: Schema.optional(Schema.Struct({ status: Schema.Literals(["pending", "approved", "rejected", "timeout", "unreachable"]), actor: Schema.optional(Schema.String), at: Schema.optional(Schema.String) })),
  outcome: Schema.optional(Schema.String),
})

/** One Loom project: a repo root and its main bundle, with the Loom that serves it. */
export const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  root: Schema.String,
  /** The child bundles the main bundle names (read-only). */
  children: Schema.Array(Schema.String),
  ledgerRev: Schema.Number,
  /** The model secret the project's `.loom/secrets` lacks, with the one-time command that stores it. */
  secret: Schema.optional(Secret),
  status: Schema.Literals(["starting", "ready", "failed"]),
  reason: Schema.optional(Schema.String),
  logPath: Schema.String,
  bundle: Schema.String,
  busy: Schema.Boolean,
  notice: Schema.optional(Schema.String),
  tasks: Schema.Array(TaskView),
  held: Schema.Array(Held),
  runs: Schema.Array(Run),
  calls: Schema.Array(Call),
})

export const State = Schema.Struct({ projects: Schema.Array(Project) })

const P = { project: Schema.String }
export const LoomCode = Ipc.define({
  id: "loom-code",
  state: State,
  methods: {
    /** Loom's `GET /definition`. */
    definition: { input: Schema.Struct(P), output: Schema.Unknown },
    /** Adds the text as a task when given, then turns a cycle (in the background). */
    run: { input: Schema.Struct({ ...P, text: Schema.optional(Schema.String) }) },
    /** Adds the text as a queued task; turns no cycle. */
    add: { input: Schema.Struct({ ...P, text: Schema.String }) },
    /** Drops a queued task (a record through the bundle's run-record adapter). */
    drop: { input: Schema.Struct({ ...P, key: Schema.String }) },
    approve: { input: Schema.Struct({ ...P, id: Schema.String }) },
    reject: { input: Schema.Struct({ ...P, id: Schema.String }) },
    /** Makes a run's session reachable (a read-only viewer when its own server is gone) and returns the session id. */
    view: { input: Schema.Struct({ ...P, leaseId: Schema.String }), output: Schema.Struct({ session: Schema.String, ended: Schema.Boolean }) },
    /** Every tool call of a run in order, from Loom's records, with each held call's release. */
    ledger: { input: Schema.Struct({ ...P, leaseId: Schema.String }), output: Schema.Array(LedgerRow) },
    readBundle: { input: Schema.Struct(P), output: Schema.String },
    /** Validates with Loom's loader; refuses with its message, else saves and restarts Loom. */
    writeBundle: { input: Schema.Struct({ ...P, text: Schema.String }), output: Schema.Struct({ ok: Schema.Boolean, message: Schema.String }) },
    /** The main bundles Loom accepts under `<root>/loom/` (children excluded). */
    discover: { input: Schema.Struct({ root: Schema.String }), output: Schema.Array(Schema.Struct({ file: Schema.String, name: Schema.String })) },
    /** Saves the project and starts its Loom; returns the project id. */
    addProject: { input: Schema.Struct({ root: Schema.String, bundle: Schema.String }), output: Schema.String },
    removeProject: { input: Schema.Struct(P) },
  },
})
