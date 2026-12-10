// What the sandboxed shell may inherit (ADR 0016 rule 6). The agent's shell is untrusted: it must not be
// able to read the Loom run token or a model provider's key out of its own environment. The fork spawns the
// shell with the whole process env, so the create.before hook drops these before the spawn.
//
// Dropped: the variable ir.loom.token_env names, this explicit list, and any name ending in one of
// SECRET_SUFFIXES (case-insensitive). Everything else (PATH, HOME, ...) stays: a build needs it.
export const SECRET_NAMES = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_ORG_ID", "AZURE_OPENAI_API_KEY", "AZURE_API_KEY",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY", "DEEPSEEK_API_KEY", "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY", "COHERE_API_KEY", "PERPLEXITY_API_KEY", "HF_TOKEN", "HUGGINGFACE_API_KEY",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
  "LOOM_MODEL_KEY", "GITHUB_TOKEN", "GH_TOKEN", "SSH_AUTH_SOCK",
] as const
export const SECRET_SUFFIXES = ["_API_KEY", "_APIKEY", "_TOKEN", "_SECRET", "_SECRET_KEY", "_ACCESS_KEY", "_PASSWORD"] as const

export function isSecretName(name: string, tokenEnv: string | null): boolean {
  if (tokenEnv !== null && name === tokenEnv) return true
  const upper = name.toUpperCase()
  return (SECRET_NAMES as readonly string[]).includes(upper) || SECRET_SUFFIXES.some((s) => upper.endsWith(s))
}

/** Remove every secret variable from `env`, in place (undefined entries are what the fork drops). */
export function scrubEnv(env: Record<string, string | undefined>, tokenEnv: string | null): void {
  for (const name of Object.keys(env)) if (isSecretName(name, tokenEnv)) delete env[name]
}
