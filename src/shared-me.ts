// A short-lived /me promise shared by the premium-credit input guards, so one
// user message does not pay two identical round trips on a premium model.
export const SHARED_ME_TTL_MS = 2_000;

export function createSharedMeFetcher<T>(opts: {
  getToken: () => string;
  fetch: (token: string) => Promise<T | undefined>;
  now?: () => number;
  ttlMs?: number;
}): () => Promise<T | undefined> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? SHARED_ME_TTL_MS;
  let cached: { token: string; at: number; promise: Promise<T | undefined> } | undefined;
  return () => {
    let token: string;
    let at: number;
    try {
      token = opts.getToken();
      at = now();
      if (cached && cached.token === token && at - cached.at < ttlMs) return cached.promise;
    } catch {
      return Promise.resolve(undefined);
    }
    let promise: Promise<T | undefined>;
    try {
      promise = opts.fetch(token).catch(() => undefined);
    } catch {
      promise = Promise.resolve(undefined);
    }
    cached = { token, at, promise };
    // A transient failure must not silence the credit guards for the whole TTL; retry on the next call.
    void promise.then((value) => {
      if (value === undefined && cached?.promise === promise) cached = undefined;
    });
    return promise;
  };
}

/** Bound a best-effort balance read; the underlying fetch may keep running, but this guard moves on. */
export function withTimeout<T>(promise: Promise<T | undefined>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([promise.catch(() => undefined), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
