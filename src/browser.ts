/**
 * Playwright browser lifecycle management.
 *
 * A single persistent Chromium profile (in ~/.mychart-mcp/browser-profile)
 * holds the MyChart session cookies, including the "remember this device"
 * MFA cookie, so the user only has to log in interactively once in a while.
 *
 * Login runs headed (visible window) so the user can type credentials and
 * complete MFA themselves; everything else runs headless. Switching modes
 * requires relaunching the persistent context — the profile carries the
 * session across relaunches.
 */

import { chromium, type BrowserContext, type Page } from "playwright";
import {
  PROFILE_DIR,
  ensureDirs,
  loadStorageState,
  saveStorageStateFile,
} from "./config.js";

let context: BrowserContext | null = null;
let currentHeadless: boolean | null = null;

export async function getContext(headless: boolean): Promise<BrowserContext> {
  if (context && currentHeadless === headless) {
    return context;
  }
  await closeBrowser();
  ensureDirs();
  // Always prefer the system-installed Chrome/Edge, in BOTH modes:
  // 1) On machines with a corrupt WinSxS store, Playwright's bundled Chrome
  //    for Testing fails to spawn ("side-by-side configuration is incorrect").
  // 2) Real Chrome's app-bound cookie encryption means session cookies
  //    written during a headed (system Chrome) login cannot be decrypted by
  //    the bundled headless shell — the whole profile must stay on one brand.
  // Real Chrome >=112 supports headless mode, including page.pdf().
  const channels: Array<string | undefined> = ["chrome", "msedge", undefined];
  const errors: string[] = [];
  for (const channel of channels) {
    try {
      context = await chromium.launchPersistentContext(PROFILE_DIR, {
        headless,
        ...(channel ? { channel } : {}),
        viewport: { width: 1280, height: 900 },
        args: ["--disable-blink-features=AutomationControlled"],
      });
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${channel ?? "bundled chromium"}: ${message.split("\n")[0]}`);
      if (/executable doesn't exist/i.test(message) && channel === undefined) {
        errors.push("Hint: run `npx playwright install chromium`");
      }
    }
  }
  if (!context) {
    throw new Error(`Failed to launch a browser. Attempts:\n${errors.join("\n")}`);
  }
  // Replay saved cookies (incl. session-scoped auth cookies that the
  // persistent profile alone would have lost on browser close).
  const saved = loadStorageState();
  if (saved?.cookies?.length) {
    try {
      await context.addCookies(
        saved.cookies as Parameters<BrowserContext["addCookies"]>[0]
      );
    } catch (error) {
      console.error(
        "Warning: could not replay saved session cookies:",
        error instanceof Error ? error.message : error
      );
    }
  }
  currentHeadless = headless;
  context.on("close", () => {
    context = null;
    currentHeadless = null;
  });
  return context;
}

/** Returns an open page in the context, reusing the first one if present. */
export async function getPage(headless: boolean): Promise<Page> {
  const ctx = await getContext(headless);
  const pages = ctx.pages();
  return pages.length > 0 ? pages[0] : await ctx.newPage();
}

/**
 * Snapshot the live context's cookies (session cookies included) to disk so
 * they survive browser relaunches and mode switches. Call after login and
 * after successful portal operations (cookies rotate).
 */
export async function persistSession(): Promise<void> {
  if (!context) return;
  try {
    const state = await context.storageState();
    saveStorageStateFile(state);
  } catch {
    // context mid-close — skip; next operation will persist again
  }
}

/**
 * Page in the currently-open context regardless of headed/headless mode,
 * falling back to headless if nothing is open. Used by the screenshot
 * tool so it never tears down a headed window mid-login.
 */
export async function getCurrentPage(): Promise<Page> {
  if (context) {
    const pages = context.pages();
    return pages.length > 0 ? pages[0] : await context.newPage();
  }
  return getPage(true);
}

export async function closeBrowser(): Promise<void> {
  if (context) {
    try {
      await context.close();
    } catch {
      // already closed (e.g. user closed the window) - ignore
    }
    context = null;
    currentHeadless = null;
  }
}

export function isBrowserOpen(): boolean {
  return context !== null;
}
