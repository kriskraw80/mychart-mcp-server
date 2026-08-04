#!/usr/bin/env node
/**
 * MCP server for Epic MyChart patient portals.
 *
 * Drives the MyChart website with Playwright using a persistent browser
 * profile: login happens once in a visible window (user types credentials
 * and completes MFA), then listing/reading/downloading test results runs
 * headless against the saved session.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  CHARACTER_LIMIT,
  getBaseUrl,
  loadConfig,
  normalizeBaseUrl,
  saveConfig,
} from "./config.js";
import {
  MyChartError,
  checkSession,
  closeBrowser,
  downloadTestResult,
  getTestResult,
  listTestResults,
  login,
  screenshot,
} from "./mychart.js";

const server = new McpServer({
  name: "mychart-mcp-server",
  version: "1.0.0",
});

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(text: string, structured?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structured ? { structuredContent: structured } : {}),
  };
}

function fail(error: unknown): ToolResult {
  const message =
    error instanceof MyChartError
      ? error.message
      : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

server.registerTool(
  "mychart_set_provider",
  {
    title: "Set MyChart Provider",
    description: `Configure which health system's MyChart site to use. Every hospital system runs its own MyChart instance at its own URL, so this must be set once before logging in.

Args:
  - url (string): Any URL from the provider's MyChart site — the login page URL pasted from a browser works fine (e.g. "https://mychart.virtua.org/MyChartPRD/Authentication/Login"). It is normalized to the instance root automatically.

Returns: The normalized base URL that was saved.

The setting persists in ~/.mychart-mcp/config.json. Changing providers invalidates any saved login session for the previous provider only in the sense that tools will now target the new site.`,
    inputSchema: {
      url: z
        .string()
        .min(4)
        .describe(
          "Any URL on your health system's MyChart site, e.g. https://mychart.virtua.org/MyChartPRD"
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ url }) => {
    try {
      const normalized = normalizeBaseUrl(url);
      const config = loadConfig();
      config.baseUrl = normalized;
      saveConfig(config);
      return ok(
        `MyChart provider set to: ${normalized}\nNext step: run mychart_login to sign in.`,
        { baseUrl: normalized }
      );
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_login",
  {
    title: "Log in to MyChart",
    description: `Open a VISIBLE browser window at the configured MyChart login page and wait for the sign-in to complete. The user types their username/password and completes any MFA prompt directly in that window — credentials are never passed through the MCP client. (Optionally, if MYCHART_USERNAME and MYCHART_PASSWORD environment variables are set on the server process, the login form is pre-filled.)

Tip: check "Remember this device" during MFA so future logins skip the code.

The session is stored in a persistent browser profile (~/.mychart-mcp/browser-profile), so once logged in, all other tools work headlessly without repeating login until the session expires.

Args:
  - timeout_seconds (number): How long to wait for the user to finish signing in (default 300, max 900).

Returns: { success, landedUrl, message }`,
    inputSchema: {
      timeout_seconds: z
        .number()
        .int()
        .min(30)
        .max(900)
        .default(300)
        .describe("Seconds to wait for the user to complete sign-in (default 300)"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ timeout_seconds }) => {
    try {
      const result = await login(timeout_seconds);
      return ok(result.message, { ...result });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_session_status",
  {
    title: "Check MyChart Session",
    description: `Check whether a MyChart provider is configured and whether the saved browser session is still logged in. Runs headless; safe to call any time.

Returns: { configured, baseUrl, loggedIn, landedUrl }. If loggedIn is false, run mychart_login.`,
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async () => {
    try {
      if (!getBaseUrl()) {
        return ok(
          "No MyChart provider configured yet. Run mychart_set_provider with your health system's MyChart URL.",
          { configured: false, loggedIn: false }
        );
      }
      const status = await checkSession(true);
      const text = status.loggedIn
        ? `Logged in. Provider: ${status.baseUrl}\nCurrent page: ${status.landedUrl}`
        : `NOT logged in (session expired or never established). Provider: ${status.baseUrl}\nRun mychart_login to sign in.`;
      return ok(text, { ...status });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_list_test_results",
  {
    title: "List MyChart Test Results",
    description: `Fetch the full list of test results from the MyChart portal (labs, imaging, pathology, etc.). Automatically expands lazy-loaded lists ("Show more") so every available result is returned, newest first as displayed by MyChart. Requires a logged-in session.

Returns: JSON with schema:
  {
    "count": number,
    "listUrl": string,          // the portal page that was scraped
    "results": [
      {
        "id": string,           // stable id for this session, e.g. "r1" — use with mychart_get_test_result / mychart_download_test_result
        "name": string,         // test name, e.g. "CBC WITH DIFFERENTIAL"
        "date": string?,        // collection/result date as shown by MyChart
        "url": string           // direct link to the result detail page
      }
    ]
  }

Error Handling:
  - "Not logged in" -> run mychart_login first.
  - If no results are recognized, use mychart_screenshot to inspect what the portal is showing.`,
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async () => {
    try {
      const { listUrl, results } = await listTestResults();
      if (results.length === 0) {
        return ok(
          `No test results were recognized on ${listUrl}. The account may have no results, or this MyChart version renders them unusually — run mychart_screenshot to see the page.`,
          { count: 0, listUrl, results: [] }
        );
      }
      const lines = [
        `# Test Results (${results.length})`,
        "",
        ...results.map(
          (r) => `- **${r.id}** — ${r.name}${r.date ? ` (${r.date})` : ""}`
        ),
        "",
        "Use mychart_get_test_result or mychart_download_test_result with an id (e.g. r1).",
      ];
      return ok(lines.join("\n"), {
        count: results.length,
        listUrl,
        results: results.map(({ id, name, date, url }) => ({ id, name, date, url })),
      });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_get_test_result",
  {
    title: "Get MyChart Test Result Details",
    description: `Open one test result and return its full readable content — component values, reference ranges, flags, and provider comments — as text. Requires a logged-in session.

Args:
  - result_id (string): An id from mychart_list_test_results (e.g. "r3"), or a full result-detail URL.

Returns: { id, name, date, url, text, truncated }. If truncated is true, use mychart_download_test_result for the complete PDF.`,
    inputSchema: {
      result_id: z
        .string()
        .min(1)
        .describe('Result id from mychart_list_test_results (e.g. "r3") or a full result URL'),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ result_id }) => {
    try {
      const detail = await getTestResult(result_id, CHARACTER_LIMIT);
      const header = `# ${detail.result.name}${detail.result.date ? ` (${detail.result.date})` : ""}\n\n`;
      return ok(header + detail.text, {
        id: detail.result.id,
        name: detail.result.name,
        date: detail.result.date,
        url: detail.result.url,
        truncated: detail.truncated,
      });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_download_test_result",
  {
    title: "Download MyChart Test Result as PDF",
    description: `Save one test result as a PDF file on disk (rendered from the result detail page). Requires a logged-in session.

Args:
  - result_id (string): An id from mychart_list_test_results (e.g. "r3"), or a full result-detail URL.
  - filename (string, optional): Base filename for the PDF; defaults to "<date> <test name>.pdf".

Files are saved to ~/.mychart-mcp/downloads. Returns: { path, bytes, id, name, date }.`,
    inputSchema: {
      result_id: z
        .string()
        .min(1)
        .describe('Result id from mychart_list_test_results (e.g. "r3") or a full result URL'),
      filename: z
        .string()
        .min(1)
        .max(150)
        .optional()
        .describe("Optional base filename for the saved PDF"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ result_id, filename }) => {
    try {
      const out = await downloadTestResult(result_id, filename);
      return ok(
        `Saved "${out.result.name}" to:\n${out.path} (${(out.bytes / 1024).toFixed(1)} KB)`,
        {
          path: out.path,
          bytes: out.bytes,
          id: out.result.id,
          name: out.result.name,
          date: out.result.date,
        }
      );
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_screenshot",
  {
    title: "Screenshot Current MyChart Page",
    description: `Debug aid: capture a full-page PNG of whatever page the automation browser is currently on (or the MyChart home page if idle). Useful when list/detail scraping reports nothing recognizable — the screenshot shows what the portal actually rendered.

Args:
  - name (string, optional): Base filename for the PNG.

Returns: { path, url }. Screenshot is saved to ~/.mychart-mcp/downloads.`,
    inputSchema: {
      name: z.string().min(1).max(100).optional().describe("Optional base filename"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ name }) => {
    try {
      const shot = await screenshot(name);
      return ok(`Screenshot of ${shot.url} saved to:\n${shot.path}`, { ...shot });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  "mychart_close_browser",
  {
    title: "Close MyChart Browser",
    description: `Close the automation browser. The login session itself is preserved in the persistent profile on disk — this only frees the browser process. The next tool call relaunches it automatically.`,
    inputSchema: {},
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => {
    try {
      await closeBrowser();
      return ok("Browser closed. Session remains saved on disk.");
    } catch (error) {
      return fail(error);
    }
  }
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("mychart-mcp-server running on stdio");
}

process.on("SIGINT", async () => {
  await closeBrowser();
  process.exit(0);
});

main().catch((error) => {
  console.error("Fatal server error:", error);
  process.exit(1);
});
