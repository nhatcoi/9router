// Per-API-key token limits: pure helpers (no DB, no request objects).
import {
  KEY_LIMIT_WINDOW_IDS,
  KEY_LIMIT_MODES,
  KEY_LIMIT_MAX_TOKENS,
  KEY_LIMIT_MAX_PERCENT,
  KEY_PLAN_PROVIDER_RE,
  KEY_PLAN_QUOTA_KEY_RE,
  inferQuotaWindowMs,
} from "@/shared/constants/keyLimits.js";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Validate client input: { "5h": { mode: "tokens"|"percent", value: number }, ... }.
 * A window set to null / omitted means "no limit for that window".
 * Rejects rather than repairs. `pools` (settings.keyLimitPools) is needed to
 * accept percent limits: a percent of an unset pool cannot be enforced.
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
export function validateKeyLimitsInput(input, pools = {}) {
  if (input === null || input === undefined) return { ok: true, value: {} };
  if (!isPlainObject(input)) return { ok: false, error: "limits must be an object" };
  const out = {};
  for (const [windowId, limit] of Object.entries(input)) {
    if (windowId === "plan") {
      if (limit === null || limit === undefined) continue;
      if (!isPlainObject(limit)) return { ok: false, error: "limits.plan must be an object" };
      const plan = {};
      for (const [provider, quotas] of Object.entries(limit)) {
        if (!KEY_PLAN_PROVIDER_RE.test(provider)) return { ok: false, error: `limits.plan: invalid provider "${provider}"` };
        if (quotas === null || quotas === undefined) continue;
        if (!isPlainObject(quotas)) return { ok: false, error: `limits.plan.${provider} must be an object` };
        const perProvider = {};
        for (const [name, raw] of Object.entries(quotas)) {
          if (!KEY_PLAN_QUOTA_KEY_RE.test(name)) return { ok: false, error: `limits.plan.${provider}: invalid quota "${name}"` };
          if (raw === null || raw === undefined) continue;
          if (!inferQuotaWindowMs(name)) return { ok: false, error: `limits.plan.${provider}: cannot tell the window of "${name}"` };
          const pct = Number(raw);
          if (!Number.isFinite(pct) || pct <= 0 || pct > KEY_LIMIT_MAX_PERCENT) return { ok: false, error: `limits.plan.${provider}["${name}"] must be a percent in (0, ${KEY_LIMIT_MAX_PERCENT}]` };
          perProvider[name] = pct;
        }
        if (Object.keys(perProvider).length) plan[provider] = perProvider;
      }
      if (Object.keys(plan).length) out.plan = plan;
      continue;
    }
    if (!KEY_LIMIT_WINDOW_IDS.includes(windowId)) return { ok: false, error: `unknown limit window "${windowId}"` };
    if (limit === null || limit === undefined) continue;
    if (!isPlainObject(limit)) return { ok: false, error: `limits.${windowId} must be an object` };
    if (!KEY_LIMIT_MODES.includes(limit.mode)) return { ok: false, error: `limits.${windowId}.mode must be "tokens" or "percent"` };
    const value = Number(limit.value);
    if (!Number.isFinite(value) || value <= 0) return { ok: false, error: `limits.${windowId}.value must be a positive number` };
    if (limit.mode === "tokens") {
      if (!Number.isInteger(value) || value > KEY_LIMIT_MAX_TOKENS) return { ok: false, error: `limits.${windowId}.value must be an integer <= ${KEY_LIMIT_MAX_TOKENS}` };
    } else {
      if (value > KEY_LIMIT_MAX_PERCENT) return { ok: false, error: `limits.${windowId}.value must be <= ${KEY_LIMIT_MAX_PERCENT}` };
      if (!(Number(pools?.[windowId]) > 0)) return { ok: false, error: `set a token pool for "${windowId}" before using a percent limit` };
    }
    out[windowId] = { mode: limit.mode, value };
  }
  return { ok: true, value: out };
}

/** Validate settings.keyLimitPools: { "5h": tokens, ... }; null/0 clears a pool. */
export function validateKeyLimitPools(input) {
  if (!isPlainObject(input)) return { ok: false, error: "keyLimitPools must be an object" };
  const out = {};
  for (const [windowId, raw] of Object.entries(input)) {
    if (!KEY_LIMIT_WINDOW_IDS.includes(windowId)) return { ok: false, error: `unknown pool window "${windowId}"` };
    if (raw === null || raw === undefined || raw === 0 || raw === "") continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > KEY_LIMIT_MAX_TOKENS) return { ok: false, error: `keyLimitPools.${windowId} must be a non-negative integer <= ${KEY_LIMIT_MAX_TOKENS}` };
    out[windowId] = n;
  }
  return { ok: true, value: out };
}

/** Parse the `limits` TEXT column. Corrupt JSON reads as "no limits" (never throws). */
export function keyLimitsFromColumn(col) {
  if (typeof col !== "string" || !col) return {};
  try {
    const parsed = JSON.parse(col);
    const checked = validateKeyLimitsInput(parsed, new Proxy({}, { get: () => 1 }));
    return checked.ok ? checked.value : {};
  } catch {
    return {};
  }
}

export function keyLimitsToColumn(limits) {
  return limits && Object.keys(limits).length ? JSON.stringify(limits) : null;
}

/** Absolute token cap for one window's limit, or null when it cannot be enforced. */
export function resolveLimitTokens(limit, pool) {
  if (!limit) return null;
  if (limit.mode === "tokens") return Math.floor(limit.value);
  const p = Number(pool);
  if (!(p > 0)) return null;
  return Math.floor((p * limit.value) / 100);
}

// Per-API-key usage limit + expiry. Pure helpers shared by the /v1 gate, the
// keys API and the dashboard. Calendar periods follow server local time (same
// as the usage dashboard's day keys); weeks start Monday.
import { KEY_LIMIT_TYPES, KEY_LIMIT_RESETS, KEY_LIMIT_MAX } from "@/shared/constants/apiKeys.js";

const TYPE_VALUES = KEY_LIMIT_TYPES.map((t) => t.value);
const RESET_VALUES = KEY_LIMIT_RESETS.map((r) => r.value);

/** [start, end) of the reset period containing `now`; both null for "never". */
export function limitPeriodBounds(reset, now = new Date()) {
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  if (reset === "daily") return { start: new Date(y, m, d), end: new Date(y, m, d + 1) };
  if (reset === "weekly") {
    const monday = d - ((now.getDay() + 6) % 7);
    return { start: new Date(y, m, monday), end: new Date(y, m, monday + 7) };
  }
  if (reset === "monthly") return { start: new Date(y, m, 1), end: new Date(y, m + 1, 1) };
  return { start: null, end: null };
}

export function isKeyExpired(key, now = new Date()) {
  return !!key?.expiresAt && new Date(key.expiresAt) <= now;
}

/** Usage figure the limit is measured in, from { cost, tokens }. */
export function usageForLimit(limit, usage) {
  if (!limit) return 0;
  return limit.type === "tokens" ? usage?.tokens || 0 : usage?.cost || 0;
}

/**
 * Limit state for one key, or null when it has neither a limit nor an expiry.
 * `usage` = { cost, tokens } spent in the current period.
 */
export function keyLimitStatus(key, usage, now = new Date()) {
  const limit = key?.limit || null;
  if (!limit && !key?.expiresAt) return null;
  const expired = isKeyExpired(key, now);
  if (!limit) return { expired, expiresAt: key.expiresAt, limit: null };
  const used = usageForLimit(limit, usage);
  const { end } = limitPeriodBounds(limit.reset, now);
  return {
    expired,
    expiresAt: key.expiresAt || null,
    limit,
    used,
    ratio: used / limit.value,
    blocked: used >= limit.value,
    resetsAt: end ? end.toISOString() : null,
  };
}

/** "$3.20" / "1.2M tokens" ("1.2M" with unit: false). */
export function formatLimitAmount(type, n, { unit = true } = {}) {
  const value = Number(n) || 0;
  if (type === "tokens") {
    const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
    return unit ? `${compact} tokens` : compact;
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
}

function parseLimit(input) {
  if (input === null) return { ok: true, value: null };
  if (typeof input !== "object") return { ok: false, error: "limit must be an object or null" };
  const { type, value, reset } = input;
  if (!TYPE_VALUES.includes(type)) return { ok: false, error: `limit.type must be one of: ${TYPE_VALUES.join(", ")}` };
  if (!RESET_VALUES.includes(reset)) return { ok: false, error: `limit.reset must be one of: ${RESET_VALUES.join(", ")}` };
  const n = Number(value);
  const max = KEY_LIMIT_MAX[type];
  if (!Number.isFinite(n) || n <= 0 || n > max) return { ok: false, error: `Limit must be greater than 0 and at most ${max}` };
  if (type === "tokens" && !Number.isInteger(n)) return { ok: false, error: "Token limit must be a whole number" };
  return { ok: true, value: { type, value: n, reset } };
}

/** Validates `limit` / `expiresAt` from a create/update body. Only present fields are returned. */
export function validateKeyLimitInput(body) {
  const value = {};
  if (body?.limit !== undefined) {
    const parsed = parseLimit(body.limit);
    if (!parsed.ok) return parsed;
    value.limit = parsed.value;
  }
  if (body?.expiresAt !== undefined) {
    if (body.expiresAt === null || body.expiresAt === "") value.expiresAt = null;
    else {
      const date = new Date(body.expiresAt);
      if (typeof body.expiresAt !== "string" || Number.isNaN(date.getTime())) {
        return { ok: false, error: "expiresAt must be a valid date" };
      }
      value.expiresAt = date.toISOString();
    }
  }
  return { ok: true, value };
}
