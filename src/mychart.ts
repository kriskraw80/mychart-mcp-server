/**
 * MyChart portal interactions: login, session checks, listing test
 * results, reading result details, and downloading results as PDF.
 *
 * MyChart's DOM varies between Epic versions and health systems, so
 * every scrape uses layered strategies (modern SPA routes first, then
 * classic pages) and permissive selectors.
 */

import * as path from "path";
import * as fs from "fs";
import type { Page } from "playwright";
import { getCurrentPage, getPage, closeBrowser, persistSession } from "./browser.js";
import {
  type CachedResult,
  DOWNLOADS_DIR,
  ensureDirs,
  getBaseUrl,
  loadCache,
  safeFilename,
  saveCache,
} from "./config.js";

const NAV_TIMEOUT = 45_000;

export class MyChartError extends Error {}

export class NotLoggedInError extends MyChartError {
  constructor() {
    super(
      "Not logged in to MyChart. Run the mychart_login tool first — it opens a browser window where you complete the sign-in (including any MFA prompt)."
    );
  }
}

function requireBaseUrl(): string {
  const base = getBaseUrl();
  if (!base) {
    throw new MyChartError(
      "No MyChart provider URL is configured. Run mychart_set_provider with the URL of your health system's MyChart site (e.g. https://mychart.virtua.org/MyChartPRD), or set the MYCHART_URL environment variable."
    );
  }
  return base;
}

async function settle(page: Page, ms = 2500): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: 10_000 });
  } catch {
    // SPAs with long-polling never go idle; fall through to a fixed wait
  }
  await page.waitForTimeout(ms);
}

/**
 * Heuristic: we're logged in when the URL isn't an authentication route
 * and no password field is visible.
 */
async function isLoggedIn(page: Page): Promise<boolean> {
  const url = page.url().toLowerCase();
  if (url === "about:blank") return false;
  if (/authentication|\/login|signin|signup|accesscheck/.test(url)) return false;
  try {
    const hasPassword = await page
      .locator('input[type="password"]:visible')
      .count();
    if (hasPassword > 0) return false;
  } catch {
    return false;
  }
  return true;
}

export interface SessionStatus {
  configured: boolean;
  baseUrl?: string;
  loggedIn: boolean;
  landedUrl?: string;
}

export async function checkSession(headless = true): Promise<SessionStatus> {
  const base = requireBaseUrl();
  const page = await getPage(headless);
  await page.goto(base, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
  await settle(page, 1500);
  const loggedIn = await isLoggedIn(page);
  if (loggedIn) await persistSession();
  return {
    configured: true,
    baseUrl: base,
    loggedIn,
    landedUrl: page.url(),
  };
}

export interface LoginResult {
  success: boolean;
  landedUrl: string;
  message: string;
}

/**
 * Opens a VISIBLE browser window at the MyChart login page and waits for
 * the user to finish signing in (polling every 2s). If MYCHART_USERNAME /
 * MYCHART_PASSWORD env vars are set, the form is pre-filled and submitted;
 * MFA is always completed by the user in the window.
 */
export async function login(timeoutSeconds: number): Promise<LoginResult> {
  const base = requireBaseUrl();
  const page = await getPage(false); // headed
  await page.goto(base, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
  await settle(page, 1500);

  if (await isLoggedIn(page)) {
    return {
      success: true,
      landedUrl: page.url(),
      message: "Already logged in — existing session is still valid.",
    };
  }

  const username = process.env.MYCHART_USERNAME;
  const password = process.env.MYCHART_PASSWORD;
  if (username && password) {
    try {
      const userField = page
        .locator(
          '#Login, #loginusername, input[name="Login"], input[name="username"], input[autocomplete="username"]'
        )
        .first();
      const passField = page
        .locator(
          '#Password, #loginpassword, input[name="Password"], input[type="password"]'
        )
        .first();
      await userField.fill(username, { timeout: 5000 });
      await passField.fill(password, { timeout: 5000 });
      await page
        .locator(
          '#submit, button[type="submit"], input[type="submit"], button:has-text("Sign in"), button:has-text("Sign In"), button:has-text("Log in")'
        )
        .first()
        .click({ timeout: 5000 });
    } catch {
      // Form layout didn't match — user completes login manually.
    }
  }

  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000).catch(() => undefined);
    if (page.isClosed()) {
      throw new MyChartError(
        "The browser window was closed before login completed. Run mychart_login again."
      );
    }
    if (await isLoggedIn(page)) {
      await settle(page, 1500);
      await persistSession();
      return {
        success: true,
        landedUrl: page.url(),
        message:
          "Login successful. The session is saved; subsequent tools run headless.",
      };
    }
  }

  return {
    success: false,
    landedUrl: page.url(),
    message: `Login did not complete within ${timeoutSeconds}s. The browser window is still open — finish signing in there, then call mychart_session_status to confirm, or call mychart_login again.`,
  };
}

/** Candidate test-result list routes across MyChart versions. */
function listUrlCandidates(base: string): string[] {
  return [
    `${base}/app/test-results`,
    `${base}/Clinical/TestResults`,
    `${base}/inside.asp?mode=labs`,
  ];
}

interface RawListItem {
  name: string;
  date?: string;
  url: string;
  snippet: string;
}

/** Runs inside the page: collect anchors that look like result-detail links. */
function extractResultLinks(): Array<{
  href: string;
  text: string;
}> {
  const re =
    /(test-?results?\/(result|details?)|TestResults\/Details|labdetail|Clinical\/TestResult)/i;
  const seen = new Set<string>();
  const out: Array<{ href: string; text: string }> = [];
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
    const href = a.href;
    if (!re.test(href) || seen.has(href)) continue;
    seen.add(href);
    // Prefer the whole list-row text (name + date usually live in the card)
    const row = a.closest("li, tr, article, [role='row'], [role='listitem']");
    const text = ((row as HTMLElement | null)?.innerText || a.innerText || "").trim();
    out.push({ href, text });
  }
  return out;
}

function parseDate(text: string): string | undefined {
  const m =
    text.match(
      /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/i
    ) || text.match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/);
  return m ? m[0] : undefined;
}

/**
 * Clicks "show more"-style buttons and scrolls until the number of result
 * links stops growing, so lazy-loaded lists are fully expanded.
 */
async function expandList(page: Page): Promise<void> {
  let lastCount = -1;
  let stable = 0;
  for (let i = 0; i < 25 && stable < 2; i++) {
    const moreButton = page
      .locator(
        'button:has-text("Show more"), button:has-text("Load more"), button:has-text("More results"), a:has-text("Show more")'
      )
      .first();
    try {
      if (await moreButton.isVisible({ timeout: 500 })) {
        await moreButton.click({ timeout: 2000 });
        await page.waitForTimeout(1200);
      }
    } catch {
      // no button — fall through to scrolling
    }
    await page.mouse.wheel(0, 4000);
    await page.waitForTimeout(800);
    const count = (await page.evaluate(extractResultLinks)).length;
    stable = count === lastCount ? stable + 1 : 0;
    lastCount = count;
  }
}

async function gotoTestResultsList(page: Page, base: string): Promise<string> {
  let lastError = "";
  for (const url of listUrlCandidates(base)) {
    try {
      const response = await page.goto(url, {
        timeout: NAV_TIMEOUT,
        waitUntil: "domcontentloaded",
      });
      await settle(page);
      if (!(await isLoggedIn(page))) {
        throw new NotLoggedInError();
      }
      if (response && response.status() >= 400) {
        lastError = `${url} returned HTTP ${response.status()}`;
        continue;
      }
      const links = await page.evaluate(extractResultLinks);
      const text = (await page.evaluate(() => document.body.innerText)) || "";
      // Accept the page if it has result links OR clearly is the results page
      if (links.length > 0 || /test results/i.test(text)) {
        return url;
      }
      lastError = `${url} loaded but no test-result content was recognized`;
    } catch (error) {
      if (error instanceof NotLoggedInError) throw error;
      lastError = `${url}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  throw new MyChartError(
    `Could not open the test results page. Last attempt: ${lastError}. ` +
      "Use mychart_screenshot to see what the browser is showing, and verify the provider URL with mychart_session_status."
  );
}

export interface ListResultsOutput {
  listUrl: string;
  results: CachedResult[];
}

export async function listTestResults(): Promise<ListResultsOutput> {
  const base = requireBaseUrl();
  const page = await getPage(true);
  const listUrl = await gotoTestResultsList(page, base);
  await expandList(page);

  const raw = await page.evaluate(extractResultLinks);
  const items: RawListItem[] = raw.map((r) => {
    const firstLine =
      r.text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)[0] || "Test result";
    return {
      name: firstLine.slice(0, 150),
      date: parseDate(r.text),
      url: r.href,
      snippet: r.text.replace(/\s+/g, " ").slice(0, 250),
    };
  });

  const cached: CachedResult[] = items.map((item, i) => ({
    id: `r${i + 1}`,
    name: item.name,
    date: item.date,
    url: item.url,
    snippet: item.snippet,
  }));
  saveCache(cached);
  await persistSession();
  return { listUrl, results: cached };
}

function resolveResult(idOrUrl: string): CachedResult {
  if (/^https?:\/\//i.test(idOrUrl)) {
    return { id: "url", name: "Test result", url: idOrUrl };
  }
  const cache = loadCache();
  const hit = cache.find((r) => r.id.toLowerCase() === idOrUrl.toLowerCase());
  if (!hit) {
    throw new MyChartError(
      `Unknown result id '${idOrUrl}'. Run mychart_list_test_results first to refresh the id list (ids look like r1, r2, ...), or pass a full result URL.`
    );
  }
  return hit;
}

async function gotoResultDetail(page: Page, result: CachedResult): Promise<void> {
  await page.goto(result.url, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
  await settle(page);
  if (!(await isLoggedIn(page))) {
    throw new NotLoggedInError();
  }
  await persistSession();
}

export interface ResultDetail {
  result: CachedResult;
  text: string;
  truncated: boolean;
}

export async function getTestResult(
  idOrUrl: string,
  characterLimit: number
): Promise<ResultDetail> {
  const result = resolveResult(idOrUrl);
  const page = await getPage(true);
  await gotoResultDetail(page, result);

  let text: string = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>(
      "main, [role='main'], #main, #content, .MainContent"
    );
    return (main || document.body).innerText;
  });
  text = text.replace(/\n{3,}/g, "\n\n").trim();

  const truncated = text.length > characterLimit;
  if (truncated) {
    text =
      text.slice(0, characterLimit) +
      "\n\n[Truncated — download the full result as PDF with mychart_download_test_result]";
  }
  return { result, text, truncated };
}

export interface DownloadOutput {
  result: CachedResult;
  path: string;
  bytes: number;
}

export async function downloadTestResult(
  idOrUrl: string,
  filename?: string
): Promise<DownloadOutput> {
  const result = resolveResult(idOrUrl);
  ensureDirs();
  const page = await getPage(true); // page.pdf() requires headless
  await gotoResultDetail(page, result);

  const base = filename
    ? filename.replace(/\.pdf$/i, "")
    : `${result.date ? result.date.replace(/\//g, "-") + " " : ""}${result.name}`;
  const outPath = path.join(DOWNLOADS_DIR, safeFilename(base, ".pdf"));

  await page.emulateMedia({ media: "print" }).catch(() => undefined);
  await page.pdf({ path: outPath, format: "Letter", printBackground: true });
  await page.emulateMedia({ media: "screen" }).catch(() => undefined);

  const bytes = fs.statSync(outPath).size;
  return { result, path: outPath, bytes };
}

export interface ScreenshotOutput {
  path: string;
  url: string;
}

export async function screenshot(name?: string): Promise<ScreenshotOutput> {
  ensureDirs();
  const page = await getCurrentPage();
  if (page.url() === "about:blank") {
    const base = requireBaseUrl();
    await page.goto(base, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
    await settle(page, 1500);
  }
  const outPath = path.join(
    DOWNLOADS_DIR,
    safeFilename(name || "mychart-screenshot", ".png")
  );
  await page.screenshot({ path: outPath, fullPage: true });
  return { path: outPath, url: page.url() };
}

export { closeBrowser };
