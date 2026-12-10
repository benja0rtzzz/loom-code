// A fake OpenAI-compatible chat endpoint, so the real fork runs a real session against no real model.
// `script` answers each request that carries tools (the agent loop); the title request has none and is
// answered with a fixed title, so it does not use up the script.
export type Step = (
  | { text: string }
  | { tool: string; input: Record<string, unknown> }
  /** The provider answers with this HTTP status and an error body (500 outage, 401 revoked key). */
  | { status: number }
  /** The provider accepts the request and never answers. */
  | { hang: true }
  /** The provider answers 200 with this raw body (malformed model output). */
  | { raw: string }
) & { delayMs?: number }

export class FakeModel {
  requests: any[] = []
  /** The Authorization header of each request. */
  auths: (string | null)[] = []
  private n = 0
  private server: ReturnType<typeof Bun.serve>
  constructor(private script: Step[] | ((body: any, n: number) => Step)) {
    this.server = Bun.serve({ port: 0, fetch: (req) => this.handle(req) })
  }
  get baseURL(): string {
    return `http://127.0.0.1:${this.server.port}/v1`
  }
  stop(): void {
    this.server.stop(true)
  }
  get config(): Record<string, unknown> {
    return this.configWith({})
  }
  /** The provider config with extra provider settings (e.g. headerTimeout, in ms). */
  configWith(settings: Record<string, unknown>): Record<string, unknown> {
    return { providers: { custom: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: this.baseURL, apiKey: "test", ...settings }, models: { fake: {} } } } }
  }
  private async handle(req: Request): Promise<Response> {
    const body = (await req.json()) as { tools?: unknown[] }
    this.requests.push(body)
    this.auths.push(req.headers.get("authorization"))
    const base = { id: `c${this.requests.length}`, object: "chat.completion.chunk", created: 1, model: "fake" }
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    const chunks: unknown[] = []
    const next = (): Step => (typeof this.script === "function" ? this.script(body, this.n++) : (this.script[this.n++] ?? { text: "done" }))
    const step = body.tools ? next() : { text: "A title" }
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs))
    if ("hang" in step) return new Promise<Response>(() => {})
    if ("status" in step) return new Response(JSON.stringify({ error: { message: `fake provider status ${step.status}`, type: "fake_error" } }), { status: step.status, headers: { "content-type": "application/json" } })
    if ("raw" in step) return new Response(step.raw, { headers: { "content-type": "text/event-stream" } })
    if ("tool" in step) {
      chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${this.n}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.input) } }] } }] })
      chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage })
    } else {
      chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: step.text } }] })
      chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })
    }
    const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n"
    return new Response(sse, { headers: { "content-type": "text/event-stream" } })
  }
}
