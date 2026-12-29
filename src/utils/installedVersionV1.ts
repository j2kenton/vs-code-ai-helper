/** The running Ensemble version, and a higher one installed beside it but not loaded. Local files only. */
import * as fs from "fs";
import * as path from "path";

export interface InstalledVersionFactsV1 {
  readonly running: string;
  readonly newer?: string;
}

function parseVersionV1(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function isHigherV1(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

/** `undefined` when the running version can't be read. */
export function readInstalledVersionV1(extensionPath: string, isDevelopment = false): InstalledVersionFactsV1 | undefined {
  let manifest: { version?: unknown; publisher?: unknown; name?: unknown };
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(extensionPath, "package.json"), "utf8")) as typeof manifest;
  } catch {
    return undefined;
  }
  if (typeof manifest.version !== "string") return undefined;
  const running = manifest.version;
  const current = parseVersionV1(running);
  const folder = path.basename(extensionPath).toLowerCase();
  const prefix = `${String(manifest.publisher)}.${String(manifest.name)}-`.toLowerCase();
  // An installed extension's folder is named after it; anything else is a development folder.
  if (isDevelopment || !current || !folder.startsWith(prefix)) return { running };
  const parent = path.dirname(extensionPath);
  try {
    let obsolete: Record<string, unknown> = {};
    try {
      obsolete = JSON.parse(fs.readFileSync(path.join(parent, ".obsolete"), "utf8")) as Record<string, unknown>;
    } catch {
      // Missing or unreadable: no folder is known to be on its way out.
    }
    const removed = new Set(Object.keys(obsolete).filter((key) => obsolete[key]).map((key) => key.toLowerCase()));
    let newer: { text: string; parts: number[] } | undefined;
    for (const name of fs.readdirSync(parent)) {
      const lower = name.toLowerCase();
      if (!lower.startsWith(prefix) || removed.has(lower)) continue;
      const text = lower.slice(prefix.length);
      const parts = parseVersionV1(text);
      if (parts && isHigherV1(parts, newer?.parts ?? current)) {
        newer = { text: parts.join("."), parts };
      }
    }
    return { running, ...(newer ? { newer: newer.text } : {}) };
  } catch {
    return { running };
  }
}

export function formatInstalledVersionV1(facts: InstalledVersionFactsV1 | undefined): string {
  if (!facts) return "Ensemble version: unknown";
  if (!facts.newer) return `Ensemble version ${facts.running} is running`;
  return `Version ${facts.running} is running; ${facts.newer} is installed but not loaded: run Developer: Reload Window (a reload stops a running round)`;
}
