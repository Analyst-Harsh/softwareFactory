export const theme = {
  accent: "cyan",
  success: "green",
  warn: "yellow",
  error: "red",
  muted: "gray",
  elephant: "magenta",
  goldfish: "#ff9f43",
} as const;

export const sym = {
  done: "✔",
  running: "◐",
  pending: "○",
  failed: "✖",
  elephant: "◆",
  goldfish: "◇",
} as const;

export const fmtCost = (usd: number) => `$${usd.toFixed(2)}`;

export function fmtTokens(n: number): string {
  if (n < 1e3) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

export const NONE = "—";

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
}

export const fmtClock = (iso: string) => new Date(iso).toTimeString().slice(0, 8);

export const DECIDE_TEXT = "Let the agent decide";
