// The audit outbox (ADR 0016 rule 5): one fsync'd JSON line per tool phase, written before the
// tool runs, shipped to Loom's POST /observations afterwards. Loom ignores a key it already
// holds, so a replay after a crash adds nothing. The shipper only ever sends complete lines: a
// crash can cut the last one short and that one is held back until it is whole (or never is).
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"

export interface OutboxRecord {
  key: string
  type: "tool_call"
  at: string
  tool: string
  /** The run's lease: how a client files the call under its run. */
  lease_id?: string
  [field: string]: unknown
}

export class Outbox {
  readonly path: string
  private fd: number
  constructor(runDir: string) {
    mkdirSync(runDir, { recursive: true })
    this.path = join(runDir, "outbox.jsonl")
    this.fd = openSync(this.path, "a")
  }
  /** Append one line and fsync before returning: the caller runs the tool only after this. */
  append(record: OutboxRecord): void {
    writeSync(this.fd, JSON.stringify(record) + "\n")
    fsyncSync(this.fd)
  }
  close(): void {
    closeSync(this.fd)
  }
}

export type Post = (records: OutboxRecord[]) => Promise<void>

const BATCH = 200 // under Loom's intake cap (MAX_RECORDS = 1000)

export class Shipper {
  private readonly path: string
  private readonly offsetPath: string
  private inflight: Promise<boolean> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  /** Last failure, for the end-of-run report. */
  lastError: string | null = null
  /** Set when a complete line is not valid JSON: shipping stops for good (retrying cannot fix a line on disk) and the run reports it. */
  halted: string | null = null

  constructor(runDir: string, private readonly post: Post) {
    this.path = join(runDir, "outbox.jsonl")
    this.offsetPath = join(runDir, "outbox.shipped")
  }

  shippedOffset(): number {
    if (!existsSync(this.offsetPath)) return 0
    const n = Number(readFileSync(this.offsetPath, "utf8").trim())
    return Number.isInteger(n) && n >= 0 ? n : 0
  }

  /** Post every complete unshipped line. True when nothing is left unshipped; false after a failed post (retry later). */
  flush(): Promise<boolean> {
    // One flush at a time; a caller that arrives meanwhile waits for it, then runs its own.
    const run = async () => {
      if (this.inflight) await this.inflight.catch(() => {})
      this.inflight = this.once()
      try {
        return await this.inflight
      } finally {
        this.inflight = null
      }
    }
    return run()
  }

  private async once(): Promise<boolean> {
    if (this.halted !== null) return false
    if (!existsSync(this.path)) return true
    let offset = this.shippedOffset()
    if (offset > statSync(this.path).size) offset = 0
    const bytes = readFileSync(this.path).subarray(offset)
    const end = bytes.lastIndexOf(0x0a)
    if (end < 0) return true
    const lines = bytes.subarray(0, end + 1).toString("utf8").split("\n").filter((l) => l.length > 0)
    let consumed = offset
    let at = 0
    try {
      while (at < lines.length) {
        const batch = lines.slice(at, at + BATCH)
        const records: OutboxRecord[] = []
        let corrupt: string | null = null
        for (const l of batch) {
          try {
            records.push(JSON.parse(l) as OutboxRecord)
          } catch {
            corrupt = l
            break
          }
        }
        // The lines before a corrupt one are whole and are shipped; the corrupt one halts shipping.
        if (records.length > 0) await this.post(records)
        at += records.length
        consumed += Buffer.byteLength(batch.slice(0, records.length).join("\n") + (records.length > 0 ? "\n" : ""))
        if (records.length > 0) this.mark(consumed)
        if (corrupt !== null) {
          this.halted = `outbox line at byte ${consumed} is not valid JSON, so nothing after it can be shipped: ${corrupt.slice(0, 80)}`
          this.lastError = this.halted
          if (this.timer) clearInterval(this.timer)
          this.timer = null
          return false
        }
      }
      this.lastError = null
      return true
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  private mark(offset: number): void {
    const tmp = this.offsetPath + ".tmp"
    writeFileSync(tmp, String(offset))
    renameSync(tmp, this.offsetPath)
  }

  start(intervalMs: number): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.flush(), intervalMs)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  async stop(retries = 3, delayMs = 500): Promise<boolean> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (let i = 0; i <= retries; i++) {
      if (await this.flush()) return true
      if (this.halted !== null) return false
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs))
    }
    return false
  }
}
