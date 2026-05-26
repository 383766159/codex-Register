#!/usr/bin/env node
/**
 * Local HeroSMS proxy (for browser-based testing).
 *
 * Why: HeroSMS handler_api.php typically does not allow browser CORS requests.
 * This server runs on localhost, serves a small HTML tester UI, and forwards
 * requests to HeroSMS via server-side fetch.
 *
 * Security:
 * - Binds to 127.0.0.1 by default.
 * - Requires an in-memory proxy token (random per run unless provided).
 * - Only serves/accepts same-origin requests.
 */

import http from "node:http";
import { readFile } from "node:fs/promises";
import crypto from "node:crypto";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 17380;
const DEFAULT_BASE_URL = "https://hero-sms.com/stubs/handler_api.php";
const DEFAULT_SERVICE = "dr";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw) continue;
    if (!raw.startsWith("--")) {
      args._.push(raw);
      continue;
    }
    const key = raw.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function json(res, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

function text(res, statusCode, body, headers = {}) {
  res.writeHead(statusCode, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(String(body ?? ""));
}

function html(res, statusCode, body) {
  res.writeHead(statusCode, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, limitBytes = 256 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limitBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function safeString(value) {
  return String(value ?? "").trim();
}

function buildUrl(baseUrl, query) {
  const url = new URL(safeString(baseUrl) || DEFAULT_BASE_URL);
  Object.entries(query || {}).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    url.searchParams.set(key, String(value));
  });
  return url.toString();
}

function maybeJson(textValue) {
  const trimmed = safeString(textValue);
  if (!trimmed) return "";
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function parseAccessNumber(payload) {
  const textValue = typeof payload === "string" ? payload : JSON.stringify(payload);
  const match = safeString(textValue).match(/^ACCESS_NUMBER:([^:]+):(.+)$/i);
  if (!match) return null;
  return {
    activationId: safeString(match[1]),
    phoneNumber: safeString(match[2]),
  };
}

function redactApiKeyInUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has("api_key")) {
      parsed.searchParams.set("api_key", "***");
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function isSameOriginRequest(req, expectedOrigins = []) {
  const origin = safeString(req.headers.origin);
  if (!origin) {
    // Browser requests from our UI are same-origin and include Origin.
    // Missing Origin likely means non-browser client; still allowed when token is correct.
    return true;
  }
  return expectedOrigins.includes(origin);
}

function normalizeAction(action) {
  const normalized = safeString(action).toLowerCase();
  const allowed = new Set([
    "getbalance",
    "getprices",
    "getnumber",
    "getnumberv2",
    "getstatus",
    "getstatusv2",
    "setstatus",
  ]);
  if (!allowed.has(normalized)) {
    return "";
  }
  // Keep original casing used by HeroSMS.
  return normalized === "getbalance" ? "getBalance"
    : normalized === "getprices" ? "getPrices"
    : normalized === "getnumber" ? "getNumber"
    : normalized === "getnumberv2" ? "getNumberV2"
    : normalized === "getstatus" ? "getStatus"
    : normalized === "getstatusv2" ? "getStatusV2"
    : "setStatus";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const host = safeString(args.host || process.env.HERO_SMS_PROXY_HOST || DEFAULT_HOST) || DEFAULT_HOST;
  const port = Math.max(1, Math.floor(Number(args.port || process.env.HERO_SMS_PROXY_PORT || DEFAULT_PORT) || DEFAULT_PORT));
  const tokenFromEnv = safeString(process.env.HERO_SMS_PROXY_TOKEN || "");
  const proxyToken = tokenFromEnv || crypto.randomBytes(16).toString("hex");
  const defaultBaseUrl = safeString(process.env.HERO_SMS_BASE_URL || DEFAULT_BASE_URL) || DEFAULT_BASE_URL;
  const defaultService = safeString(process.env.HERO_SMS_SERVICE || DEFAULT_SERVICE) || DEFAULT_SERVICE;

  const origin127 = `http://127.0.0.1:${port}`;
  const originLocalhost = `http://localhost:${port}`;
  const expectedOrigins = [origin127, originLocalhost];

  const server = http.createServer(async (req, res) => {
    try {
      const method = safeString(req.method).toUpperCase();
      const url = new URL(req.url || "/", origin127);
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/health") {
        json(res, 200, { ok: true });
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const template = await readFile(new URL("./herosms-tester.html", import.meta.url), "utf8");
        const htmlText = template
          .replaceAll("__PROXY_TOKEN__", proxyToken)
          .replace(
            /window\.__HERO_SMS_DEFAULTS__\s*=\s*\{[\s\S]*?\};/m,
            `window.__HERO_SMS_DEFAULTS__ = ${JSON.stringify({ baseUrl: defaultBaseUrl, service: defaultService }, null, 2)};`
          );
        html(res, 200, htmlText);
        return;
      }

      if (method === "POST" && pathname === "/api/call") {
        const headerToken = safeString(req.headers["x-proxy-token"]);
        if (!headerToken || headerToken !== proxyToken) {
          json(res, 401, { ok: false, error: "Unauthorized (missing/invalid proxy token)" });
          return;
        }
        if (!isSameOriginRequest(req, expectedOrigins)) {
          json(res, 403, { ok: false, error: "Forbidden (unexpected Origin)" });
          return;
        }

        const body = await readJsonBody(req);
        const action = normalizeAction(body.action);
        if (!action) {
          json(res, 400, { ok: false, error: "Invalid action" });
          return;
        }

        const apiKey = safeString(body.apiKey || process.env.HERO_SMS_API_KEY || "");
        if (!apiKey) {
          json(res, 400, { ok: false, error: "Missing apiKey (provide in UI or set HERO_SMS_API_KEY)" });
          return;
        }

        const baseUrl = safeString(body.baseUrl || defaultBaseUrl) || defaultBaseUrl;
        const service = safeString(body.service || defaultService) || defaultService;
        const country = body.country !== undefined && body.country !== null && safeString(body.country) !== ""
          ? Math.floor(Number(body.country))
          : undefined;
        const id = safeString(body.id || "");
        const status = body.status !== undefined && body.status !== null && safeString(body.status) !== ""
          ? Math.floor(Number(body.status))
          : undefined;
        const maxPrice = body.maxPrice !== undefined && body.maxPrice !== null && safeString(body.maxPrice) !== ""
          ? safeString(body.maxPrice)
          : undefined;
        const fixedPrice = Boolean(body.fixedPrice);

        const query = {
          api_key: apiKey,
          action,
          ...(action === "getPrices" || action === "getNumber" || action === "getNumberV2" ? { service } : {}),
          ...(action === "getPrices" || action === "getNumber" || action === "getNumberV2" ? { country } : {}),
          ...(action === "getStatus" || action === "getStatusV2" || action === "setStatus" ? { id } : {}),
          ...(action === "setStatus" ? { status } : {}),
          ...(action === "getNumber" || action === "getNumberV2" ? (maxPrice !== undefined ? { maxPrice } : {}) : {}),
          ...(action === "getNumber" || action === "getNumberV2" ? (maxPrice !== undefined && fixedPrice ? { fixedPrice: "true" } : {}) : {}),
        };

        if ((action === "getPrices" || action === "getNumber" || action === "getNumberV2") && (!Number.isFinite(country) || country <= 0)) {
          json(res, 400, { ok: false, error: "Missing/invalid country" });
          return;
        }
        if ((action === "getStatus" || action === "getStatusV2" || action === "setStatus") && !id) {
          json(res, 400, { ok: false, error: "Missing activation id" });
          return;
        }
        if (action === "setStatus" && (!Number.isFinite(status) || status <= 0)) {
          json(res, 400, { ok: false, error: "Missing/invalid status" });
          return;
        }

        const upstreamUrl = buildUrl(baseUrl, query);
        const upstreamRes = await fetch(upstreamUrl, { method: "GET" });
        const rawText = await upstreamRes.text();
        const payload = maybeJson(rawText);

        json(res, 200, {
          ok: upstreamRes.ok,
          status: upstreamRes.status,
          action,
          requestUrl: redactApiKeyInUrl(upstreamUrl),
          rawText,
          payload,
          parsed: parseAccessNumber(payload),
        });
        return;
      }

      text(res, 404, "Not Found");
    } catch (error) {
      json(res, 500, { ok: false, error: String(error?.message || error) });
    }
  });

  server.listen(port, host, () => {
    process.stdout.write(`HeroSMS proxy listening:\n- ${origin127}/\n`);
    if (!tokenFromEnv) {
      process.stdout.write("Proxy token: (generated per run, already embedded in the served UI)\n");
    } else {
      process.stdout.write("Proxy token: (from HERO_SMS_PROXY_TOKEN)\n");
    }
  });
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
  process.exit(1);
});

