// The Agent SDK decides which model version "opus", "sonnet" and "haiku" mean, so an old SDK means old models.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK = "@anthropic-ai/claude-agent-sdk";
const BEHIND = 10; // it is released almost every weekday, so this is about two weeks

/** A line to show when the SDK is well behind; undefined if it is recent or a version can't be read. */
export function updateNotice(installed: string, latest: string): string | undefined {
  const [a, b] = [installed, latest].map((v) =>
    v
      .match(/^(\d+)\.(\d+)\.(\d+)$/)
      ?.slice(1)
      .map(Number),
  );
  if (!a || !b) return undefined;
  const major = b[0] - a[0] || b[1] - a[1];
  if (major < 0 || (major === 0 && b[2] - a[2] < BEHIND)) return undefined;
  return `Claude Agent SDK ${latest} is out (you have ${installed}). Updating may switch opus, sonnet and haiku to newer models: run \`corepack pnpm update ${SDK}\` in the factory's folder.`;
}

/** Asks npm for the newest version. Never fails or holds up a run: offline just means no notice. */
export async function checkSdk(): Promise<string | undefined> {
  try {
    const file = join(dirname(fileURLToPath(import.meta.resolve(SDK))), "package.json");
    const installed = JSON.parse(readFileSync(file, "utf8")).version;
    const r = await fetch(`https://registry.npmjs.org/${SDK}/latest`, {
      signal: AbortSignal.timeout(1500),
    });
    return r.ok ? updateNotice(installed, (await r.json()).version) : undefined;
  } catch {
    return undefined;
  }
}
