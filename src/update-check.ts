// Startup version check. Offline-safe by construction (R4) — every
// failure mode (throw, non-200, malformed JSON, non-semver, timeout) falls
// through to an `{ action: "ok", failed: true }` result, never to a block. Uses the one shared `compareVersions` (@freepi/shared) — no second
// copy of the semver logic here.
import { compareVersions } from "@freepi/shared/version";

export interface ClientVersionCheck {
  action: "block" | "notice" | "ok";
  latest?: string;
  /** The server's minimum version; set on "block" so the update message can name it. */
  min?: string;
  /** Server-reported active model to display (see /client-version). */
  model?: string;
  /** The selectable model catalog (id = request model, name = label). */
  models?: Array<{
    id: string;
    name: string;
    section?: string;
    display_name?: string;
    access?: "free_unlimited" | "free" | "premium_only";
    usage_x?: string | null;
    unavailable?: boolean;
    healthy?: boolean;
    vision?: boolean;
    checkpoint?: string;
    tier?: "regular" | "premium";
    input_credits_per_mtok?: number;
    output_credits_per_mtok?: number;
  }>;
  /** Optional one-line startup notice (e.g. a trial data-handling disclosure). */
  notice?: string;
  /** Sticky A/B assignments from /client-version (absent on old servers). */
  experiments?: Record<string, { variant: "control" | "treatment"; recent_hours?: number }>;
  /** True when the check itself failed (timeout, network error, non-200, bad body); the result is a plain "ok" then. */
  failed?: true;
}

type ModelRow = NonNullable<ClientVersionCheck["models"]>[number];
type Experiments = NonNullable<ClientVersionCheck["experiments"]>;

// Lightweight parser matching the old zod ClientVersionResponseSchema shape without loading zod at startup
// (~15 MB RSS / ~190 ms CPU under Node just for the schema library). Unknown keys are ignored like zod's
// default object strip; malformed optional fields still fail the whole check.
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function sanitizeModelRow(value: unknown): ModelRow | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return undefined;
  const out: Record<string, unknown> = { id: value.id, name: value.name };
  for (const key of ["section", "display_name", "checkpoint", "stats_id"] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "string") return undefined;
      out[key] = value[key];
    }
  }
  for (const key of ["usage_x", "note"] as const) {
    if (value[key] !== undefined) {
      if (value[key] !== null && typeof value[key] !== "string") return undefined;
      out[key] = value[key];
    }
  }
  if (value.tier !== undefined) {
    if (value.tier !== "regular" && value.tier !== "premium") return undefined;
    out.tier = value.tier;
  }
  if (value.access !== undefined) {
    if (value.access !== "free_unlimited" && value.access !== "free" && value.access !== "premium_only")
      return undefined;
    out.access = value.access;
  }
  for (const key of ["free", "unavailable", "healthy", "vision"] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "boolean") return undefined;
      out[key] = value[key];
    }
  }
  for (const key of ["input_credits_per_mtok", "output_credits_per_mtok"] as const) {
    if (value[key] !== undefined) {
      const n = value[key];
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return undefined;
      out[key] = n;
    }
  }
  if (value.prompt_cache !== undefined) {
    const pc = value.prompt_cache;
    if (!isRecord(pc) || typeof pc.supported !== "boolean") return undefined;
    const clean: Record<string, unknown> = { supported: pc.supported };
    for (const key of ["short", "long"] as const) {
      if (pc[key] !== undefined) {
        const n = pc[key];
        if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) return undefined;
        clean[key] = n;
      }
    }
    if (pc.supports_long_retention !== undefined) {
      if (typeof pc.supports_long_retention !== "boolean") return undefined;
      clean.supports_long_retention = pc.supports_long_retention;
    }
    if (pc.refreshes_on_hit !== undefined) {
      if (pc.refreshes_on_hit !== null && typeof pc.refreshes_on_hit !== "boolean") return undefined;
      clean.refreshes_on_hit = pc.refreshes_on_hit;
    }
    out.prompt_cache = clean;
  }
  return out as ModelRow;
}

export function parseModelsPayload(value: unknown): ModelRow[] | undefined {
  if (!isRecord(value) || value.models === undefined || !Array.isArray(value.models)) return undefined;
  const rows: ModelRow[] = [];
  for (const item of value.models) {
    const row = sanitizeModelRow(item);
    if (!row) return undefined;
    rows.push(row);
  }
  return rows;
}

function parseExperiments(value: unknown): Experiments | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  const out: Record<string, { variant: "control" | "treatment"; recent_hours?: number }> = Object.create(null);
  const entries = Object.entries(value);
  if (entries.length > 64) return undefined;
  for (const [key, item] of entries) {
    if (!key || key.length > 80 || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!isRecord(item) || (item.variant !== "control" && item.variant !== "treatment")) return undefined;
    if (
      item.recent_hours !== undefined &&
      (typeof item.recent_hours !== "number" || !Number.isFinite(item.recent_hours))
    ) {
      return undefined;
    }
    // Preserve extra scalar experiment knobs without exposing prototype setters.
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(item)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) extra[k] = v;
    }
    out[key] = { variant: item.variant, ...(extra as { recent_hours?: number }) };
  }
  return out;
}

function parseClientVersionPayload(value: unknown):
  | {
      min: string;
      latest: string;
      model?: string;
      models?: ModelRow[];
      notice?: string;
      experiments?: Experiments;
    }
  | undefined {
  if (!isRecord(value) || typeof value.min !== "string" || typeof value.latest !== "string") return undefined;
  for (const key of [
    "model",
    "default_model",
    "notice",
    "min_desktop_version",
    "latest_desktop_version",
    "min_web_version",
    "latest_web_version",
    "min_dsh_plugin_version",
    "latest_dsh_plugin_version",
    "desktop_download_url",
  ]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return undefined;
  }
  const models = value.models === undefined ? undefined : parseModelsPayload(value);
  const experiments = parseExperiments(value.experiments);
  const out: {
    min: string;
    latest: string;
    model?: string;
    models?: ModelRow[];
    notice?: string;
    experiments?: Experiments;
  } = {
    min: value.min,
    latest: value.latest,
  };
  if (typeof value.model === "string") out.model = value.model;
  if (models) out.models = models;
  if (typeof value.notice === "string") out.notice = value.notice;
  if (experiments) out.experiments = experiments;
  return out;
}

export async function checkClientVersion(
  baseUrl: string,
  cliVersion: string,
  fetchImpl: typeof fetch = fetch,
  jwt?: string | null,
  timeoutMs = 3_000,
): Promise<ClientVersionCheck> {
  try {
    const res = await fetchImpl(new URL("/client-version", baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: jwt ? { authorization: `Bearer ${jwt}` } : undefined,
      // Carries the stored JWT when one exists — never forward it across a redirect.
      redirect: "error",
    });
    if (!res.ok) return { action: "ok", failed: true };
    const parsed = parseClientVersionPayload(await res.json());
    if (!parsed) return { action: "ok", failed: true };
    const { min, latest, model, models, notice, experiments } = parsed;
    // Only attach model/models/notice when present, so a plain {min,latest}
    // response still returns exactly {action,...} (keeps the shape minimal).
    const extra: {
      model?: string;
      models?: Array<{
        id: string;
        name: string;
        section?: string;
        display_name?: string;
        access?: "free_unlimited" | "free" | "premium_only";
        usage_x?: string | null;
        unavailable?: boolean;
        healthy?: boolean;
        vision?: boolean;
        checkpoint?: string;
        tier?: "regular" | "premium";
        input_credits_per_mtok?: number;
        output_credits_per_mtok?: number;
      }>;
      notice?: string;
      experiments?: Record<string, { variant: "control" | "treatment"; recent_hours?: number }>;
    } = {};
    if (model !== undefined) extra.model = model;
    if (models !== undefined) extra.models = models;
    if (notice !== undefined) extra.notice = notice;
    if (experiments !== undefined) extra.experiments = experiments;

    if (compareVersions(cliVersion, min) === -1) return { action: "block", latest, min, ...extra };
    if (compareVersions(cliVersion, latest) === -1) return { action: "notice", latest, ...extra };
    return { action: "ok", ...extra };
  } catch {
    return { action: "ok", failed: true };
  }
}
