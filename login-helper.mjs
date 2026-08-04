/**
 * Standalone interactive login helper.
 *
 * Opens the configured MyChart login page in a VISIBLE system-Chrome window
 * using the same persistent profile as the MCP server, waits for the user to
 * sign in (+ MFA), then closes. The MCP server (headless) picks up the saved
 * session afterwards. Useful when the MCP server process is running an older
 * build, or for re-login without going through MCP at all.
 */
import { chromium } from "playwright";
import fs from "fs";
import os from "os";
import path from "path";

const dataDir = path.join(os.homedir(), ".mychart-mcp");
const profile = path.join(dataDir, "browser-profile");
const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
const base = config.baseUrl;
if (!base) {
  console.error("No baseUrl in ~/.mychart-mcp/config.json — run mychart_set_provider first.");
  process.exit(1);
}

const TIMEOUT_MS = 30 * 60 * 1000;

let ctx;
for (const channel of ["chrome", "msedge", undefined]) {
  try {
    ctx = await chromium.launchPersistentContext(profile, {
      headless: false,
      ...(channel ? { channel } : {}),
      viewport: { width: 1280, height: 900 },
      args: ["--disable-blink-features=AutomationControlled"],
    });
    console.log(`Launched headed browser (${channel ?? "bundled chromium"})`);
    break;
  } catch (e) {
    console.error(`${channel ?? "bundled"} failed: ${e.message.split("\n")[0]}`);
  }
}
if (!ctx) process.exit(2);

const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(base, { waitUntil: "domcontentloaded", timeout: 45000 });

async function loggedIn() {
  const url = page.url().toLowerCase();
  if (/authentication|\/login|signin|signup|accesscheck/.test(url)) return false;
  try {
    if ((await page.locator('input[type="password"]:visible').count()) > 0) return false;
  } catch {
    return false;
  }
  return true;
}

const deadline = Date.now() + TIMEOUT_MS;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  if (page.isClosed()) {
    console.error("RESULT: window closed before login completed");
    await ctx.close().catch(() => {});
    process.exit(3);
  }
  if (await loggedIn()) {
    console.log(`RESULT: LOGIN SUCCESS — landed on ${page.url()}`);
    await new Promise((r) => setTimeout(r, 2000)); // let cookies settle
    // MyChart's auth cookie is session-scoped and would die with the window;
    // export the full storage state so headless launches can replay it.
    const state = await ctx.storageState();
    fs.writeFileSync(path.join(dataDir, "storage-state.json"), JSON.stringify(state));
    console.log(`Saved session state (${state.cookies.length} cookies).`);
    await ctx.close();
    process.exit(0);
  }
}
console.error("RESULT: TIMEOUT — login not completed within 30 minutes");
await ctx.close().catch(() => {});
process.exit(4);
