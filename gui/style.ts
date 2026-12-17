// Shared inline styles; colours are the app's design tokens only.
import type { JSX } from "solid-js"

export const tone = (c: string) => `var(--v2-state-fg-${c})`
export const muted = { color: "var(--v2-text-text-muted)", "font-size": "12px" } satisfies JSX.CSSProperties
export const mono: JSX.CSSProperties = { "font-family": "var(--font-family-mono)", "font-size": "12px" }
export const row: JSX.CSSProperties = { display: "flex", gap: "8px", "align-items": "center", "justify-content": "space-between", "min-width": "0" }
export const stack = (gap = "8px"): JSX.CSSProperties => ({ display: "flex", "flex-direction": "column", gap, "min-width": "0" })
export const code: JSX.CSSProperties = {
  ...mono,
  margin: "0",
  padding: "8px",
  "border-radius": "6px",
  background: "var(--v2-background-bg-base)",
  border: "1px solid var(--v2-border-border-muted)",
  "white-space": "pre-wrap",
  "word-break": "break-all",
  "max-height": "160px",
  overflow: "auto",
}
export const field: JSX.CSSProperties = {
  width: "100%",
  padding: "8px",
  "border-radius": "6px",
  border: "1px solid var(--v2-border-border-base)",
  background: "var(--v2-background-bg-base)",
  color: "inherit",
  font: "inherit",
  "box-sizing": "border-box",
}
