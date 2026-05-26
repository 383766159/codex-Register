#!/usr/bin/env node
/**
 * HeroSMS API tester (manual debug tool).
 *
 * This script exercises common HeroSMS "handler_api.php" actions:
 * - getBalance
 * - getPrices
 * - getNumber / getNumberV2
 * - getStatus / getStatusV2
 * - setStatus
 *
 * Notes:
 * - Some actions (getNumber*) create/allocate an activation on the provider side.
 * - Use only with accounts/keys you own and in accordance with the provider's ToS.
 */

const DEFAULT_BASE_URL = 'https://hero-sms.com/stubs/handler_api.php';
const DEFAULT_SERVICE = 'dr';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw) continue;
    if (!raw.startsWith('--')) {
      args._.push(raw);
      continue;
    }
    const key = raw.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function toNumber(value, fallback = null) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function buildUrl(baseUrl, params) {
  const url = new URL(String(baseUrl || DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL);
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    url.searchParams.set(key, String(value));
  });
  return url.toString();
}

function maybeJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function parseAccessNumber(text) {
  const match = String(text || '').trim().match(/^ACCESS_NUMBER:([^:]+):(.+)$/i);
  if (!match) return null;
  return {
    activationId: String(match[1] || '').trim(),
    phoneNumber: String(match[2] || '').trim(),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request({ baseUrl, apiKey, action, service, country, maxPrice, fixedPrice, id, status }) {
  if (!apiKey) {
    throw new Error('Missing --api-key (or set HERO_SMS_API_KEY).');
  }
  const query = {
    api_key: apiKey,
    action,
  };
  if (service) query.service = service;
  if (country !== null && country !== undefined) query.country = country;
  if (maxPrice !== null && maxPrice !== undefined) query.maxPrice = maxPrice;
  if (fixedPrice) query.fixedPrice = 'true';
  if (id) query.id = id;
  if (status !== null && status !== undefined) query.status = status;

  const url = buildUrl(baseUrl, query);
  const res = await fetch(url, { method: 'GET' });
  const rawText = await res.text();
  const payload = maybeJson(rawText);
  return {
    ok: res.ok,
    status: res.status,
    url,
    rawText,
    payload,
  };
}

function print(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function usage() {
  process.stdout.write(
`HeroSMS tester

Usage:
  node scripts/test-herosms.mjs <command> [options]

Commands:
  balance
  prices
  acquire
  status
  cancel
  complete

Common options:
  --api-key <key>           (or env HERO_SMS_API_KEY)
  --base-url <url>          default: ${DEFAULT_BASE_URL}
  --service <code>          default: ${DEFAULT_SERVICE}
  --country <id>            e.g. 52
  --max-price <number>      optional, e.g. 0.1
  --fixed-price             add fixedPrice=true (when max-price is set)

Acquire options:
  --prefer v2|v1            default: v2 (try getNumberV2 then getNumber)
  --attempts <n>            default: 3
  --delay-ms <ms>           default: 2000

Status options:
  --id <activationId>
  --prefer v2|v1            default: v2 (getStatusV2 vs getStatus)

Cancel/complete options:
  --id <activationId>
  cancel   uses setStatus=8
  complete uses setStatus=6
`
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = String(args._[0] || '').trim().toLowerCase();
  if (args.help || args.h) {
    usage();
    process.exit(0);
  }
  if (!command) {
    usage();
    process.exit(1);
  }

  const apiKey = String(args['api-key'] || process.env.HERO_SMS_API_KEY || '').trim();
  const baseUrl = String(args['base-url'] || process.env.HERO_SMS_BASE_URL || DEFAULT_BASE_URL).trim();
  const service = String(args.service || process.env.HERO_SMS_SERVICE || DEFAULT_SERVICE).trim() || DEFAULT_SERVICE;
  const country = args.country !== undefined ? Math.floor(Number(args.country)) : undefined;
  const maxPrice = args['max-price'] !== undefined ? String(args['max-price']) : undefined;
  const fixedPrice = Boolean(args['fixed-price']);
  const prefer = String(args.prefer || 'v2').trim().toLowerCase();
  const id = String(args.id || '').trim();

  if (command === 'balance') {
    const res = await request({ baseUrl, apiKey, action: 'getBalance' });
    print(res);
    return;
  }

  if (command === 'prices') {
    if (!country) {
      throw new Error('Missing --country for prices.');
    }
    const res = await request({ baseUrl, apiKey, action: 'getPrices', service, country });
    print(res);
    return;
  }

  if (command === 'acquire') {
    if (!country) {
      throw new Error('Missing --country for acquire.');
    }
    const attempts = Math.max(1, Math.floor(Number(args.attempts || 3) || 3));
    const delayMs = Math.max(0, Math.floor(Number(args['delay-ms'] || 2000) || 2000));
    const actions = prefer === 'v1' ? ['getNumber', 'getNumberV2'] : ['getNumberV2', 'getNumber'];

    for (let round = 1; round <= attempts; round += 1) {
      for (const action of actions) {
        const res = await request({
          baseUrl,
          apiKey,
          action,
          service,
          country,
          maxPrice,
          fixedPrice: fixedPrice && maxPrice !== undefined,
        });
        const text = typeof res.payload === 'string' ? res.payload : JSON.stringify(res.payload);
        const parsed = parseAccessNumber(text);
        print({
          round,
          action,
          ok: res.ok,
          status: res.status,
          url: res.url,
          payload: res.payload,
          parsed,
        });
        if (parsed?.activationId && parsed?.phoneNumber) {
          return;
        }
      }
      if (round < attempts && delayMs) {
        await sleep(delayMs);
      }
    }
    process.exitCode = 2;
    return;
  }

  if (command === 'status') {
    if (!id) {
      throw new Error('Missing --id for status.');
    }
    const action = prefer === 'v1' ? 'getStatus' : 'getStatusV2';
    const res = await request({ baseUrl, apiKey, action, id });
    print(res);
    return;
  }

  if (command === 'cancel' || command === 'complete') {
    if (!id) {
      throw new Error('Missing --id for cancel/complete.');
    }
    const status = command === 'cancel' ? 8 : 6;
    const res = await request({ baseUrl, apiKey, action: 'setStatus', id, status });
    print(res);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
  process.exit(1);
});
