// Fire-and-forget experiment telemetry to POST /telemetry/experiment.
// Shared across main.ts, run.ts, and pi-launch.ts so headers, timeouts, and
// redirect hardening stay in one place.

export interface ReportExperimentOptions {
  baseUrl: string;
  jwt: string;
  experiment: string;
  event: string;
  extra?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}

export function reportExperiment(opts: ReportExperimentOptions): void {
  try {
    const fetchImpl = opts.fetchImpl ?? fetch;
    void fetchImpl(new URL("/telemetry/experiment", opts.baseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${opts.jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...(opts.extra ?? {}),
        experiment: opts.experiment,
        event: opts.event,
      }),
      signal: AbortSignal.timeout(3_000),
      redirect: "error",
    }).catch(() => {});
  } catch {
    // fire-and-forget: malformed base URLs and synchronous fetch throws must never affect startup
  }
}

/** Count-only ping for a run that stayed on the user's own key: provider id, nothing else. Never throws. */
export function postByoTurn(opts: {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  provider: string;
  fetchImpl?: typeof fetch;
}): void {
  void (async () => {
    const token = await opts.getToken();
    await (opts.fetchImpl ?? fetch)(new URL("/telemetry/byo-turn", opts.baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ provider: opts.provider }),
      signal: AbortSignal.timeout(3_000),
      redirect: "error",
    });
  })().catch(() => {});
}
