/**
 * Direct driver for the freshly-built dist/ code, used when the MCP server
 * process registered in Claude Code is still running an older build.
 * Usage: node run-direct.mjs <status|list|get <id>|download <id>>
 */
import { checkSession, listTestResults, getTestResult, downloadTestResult, closeBrowser } from "./dist/mychart.js";

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === "status") {
    console.log(JSON.stringify(await checkSession(true), null, 2));
  } else if (cmd === "list") {
    const out = await listTestResults();
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === "get") {
    const out = await getTestResult(arg, 25000);
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === "download") {
    const out = await downloadTestResult(arg);
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.error("usage: node run-direct.mjs <status|list|get <id>|download <id>>");
    process.exit(1);
  }
} catch (e) {
  console.error("ERROR: " + (e && e.message ? e.message : e));
  process.exitCode = 1;
} finally {
  await closeBrowser();
}
