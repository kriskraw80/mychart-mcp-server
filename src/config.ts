/**
 * Configuration, data directories, and the test-result cache for the
 * MyChart MCP server. All state lives under ~/.mychart-mcp so the
 * project folder stays clean and OneDrive doesn't sync browser profiles.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const DATA_DIR = path.join(os.homedir(), ".mychart-mcp");
export const PROFILE_DIR = path.join(DATA_DIR, "browser-profile");
export const DOWNLOADS_DIR = path.join(DATA_DIR, "downloads");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const CACHE_FILE = path.join(DATA_DIR, "results-cache.json");
export const STATE_FILE = path.join(DATA_DIR, "storage-state.json");

export const CHARACTER_LIMIT = 25000;

export interface Config {
  baseUrl?: string;
}

export interface CachedResult {
  id: string;
  name: string;
  date?: string;
  url: string;
  snippet?: string;
}

export function ensureDirs(): void {
  for (const dir of [DATA_DIR, PROFILE_DIR, DOWNLOADS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadConfig(): Config {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8")) as Config;
  } catch {
    return {};
  }
}

export function saveConfig(config: Config): void {
  ensureDirs();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), "utf-8");
}

/**
 * The MyChart instance root, e.g. "https://mychart.virtua.org/MyChartPRD".
 * Priority: saved config, then MYCHART_URL env var.
 */
export function getBaseUrl(): string | undefined {
  const config = loadConfig();
  const raw = config.baseUrl || process.env.MYCHART_URL;
  return raw ? normalizeBaseUrl(raw) : undefined;
}

/**
 * Strip well-known MyChart sub-paths (login pages, SPA routes) so any URL
 * the user pastes from their browser resolves to the instance root.
 * "https://mychart.org.com/MyChart/Authentication/Login?..." ->
 * "https://mychart.org.com/MyChart"
 */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    url = new URL(`https://${raw.trim()}`);
  }
  const markers = [
    "authentication",
    "app",
    "home",
    "inside.asp",
    "clinical",
    "visits",
    "signup",
    "accesscheck",
  ];
  const segments = url.pathname.split("/").filter(Boolean);
  const cutAt = segments.findIndex((s) => markers.includes(s.toLowerCase()));
  const kept = cutAt === -1 ? segments : segments.slice(0, cutAt);
  return `${url.origin}${kept.length ? "/" + kept.join("/") : ""}`;
}

export function loadCache(): CachedResult[] {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8")) as CachedResult[];
  } catch {
    return [];
  }
}

export function saveCache(results: CachedResult[]): void {
  ensureDirs();
  fs.writeFileSync(CACHE_FILE, JSON.stringify(results, null, 2), "utf-8");
}

/**
 * Saved browser storage state (cookies incl. session cookies). MyChart's
 * auth cookie is session-scoped — it dies when the browser closes — so we
 * persist it explicitly and replay it into every fresh launch.
 */
export interface StoredState {
  cookies?: unknown[];
}

export function loadStorageState(): StoredState | null {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf-8")) as StoredState;
  } catch {
    return null;
  }
}

export function saveStorageStateFile(state: unknown): void {
  ensureDirs();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state), "utf-8");
}

/** Windows-safe filename from a result name/date. */
export function safeFilename(name: string, ext: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${cleaned || "test-result"}${ext}`;
}
