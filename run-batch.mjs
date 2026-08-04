/**
 * Fetch details for multiple result ids in one browser session.
 * Usage: node run-batch.mjs r2 r3 r4 ...
 */
import { getTestResult, closeBrowser } from "./dist/mychart.js";

const ids = process.argv.slice(2);
const out = [];
try {
  for (const id of ids) {
    try {
      const d = await getTestResult(id, 12000);
      out.push({ id, name: d.result.name, date: d.result.date, text: d.text });
      console.error(`fetched ${id}`);
    } catch (e) {
      out.push({ id, error: e.message });
      console.error(`FAILED ${id}: ${e.message}`);
    }
  }
} finally {
  await closeBrowser();
}
console.log(JSON.stringify(out, null, 1));
