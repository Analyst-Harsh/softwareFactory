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

/** One soft color per model family, apart from the role and status colors. */
const MODEL_COLORS: Record<string, string> = {
  opus: "#b69cff", // violet
  sonnet: "#7cc4ff", // sky
  haiku: "#7fe0c3", // mint
  fable: "#ff9ecb", // rose
};

/** "claude-opus-5-6" → "Opus 5.6" in its family's color; an id it doesn't know is shown as it is. */
export function modelBadge(id: string): { label: string; color: string } {
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=$|-|\[)/);
  if (!m) return { label: id, color: theme.muted };
  const [, family, major, minor] = m;
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return {
    label: `${name} ${major}${minor ? `.${minor}` : ""}`,
    color: MODEL_COLORS[family] ?? theme.muted,
  };
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
}

export const fmtClock = (iso: string) => new Date(iso).toTimeString().slice(0, 8);

export const DECIDE_TEXT = "Let the agent decide";
