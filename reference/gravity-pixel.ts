// Gravity's terminal pixel (their publisher requirement: ads must be served
// through a Gravity SDK). Started by the CLI process only, after the user has
// accepted the consent version that discloses it (run.ts) — never from the ad
// extension's pi hooks. It must never block or crash startup.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { GRAVITY_CONTEXT_MAX_BYTES } from "@freepi/shared/constants";

/** Public identifier of our Gravity pixel (not a secret). */
export const GRAVITY_PIXEL_ID = "6cd74804-0541-4d9b-899d-d7fceb465b6f";

/** FREEPI_NO_GRAVITY_PIXEL accepts both documented forms, case-insensitively for "true". */
export function gravityPixelDisabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env.FREEPI_NO_GRAVITY_PIXEL;
  return raw === "1" || raw?.toLowerCase() === "true";
}

type GravitySdk = typeof import("@gravity-ai/api");

/** `sub` of the session JWT = our user id. Unverified decode; used only to derive the same sha256 id the server sends Gravity. */
function userIdFromJwt(jwt: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: unknown };
    return typeof payload.sub === "string" ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The SDK's start() registers process.on("SIGINT"/"SIGTERM") handlers that call
 * process.exit(0) (index.mjs:815-822), which would bypass pi's terminal restore
 * and its own signal handling. They are added after async awaits (798-808), so
 * no synchronous patch can catch them. Instead, watch `newListener` and remove
 * exactly those two handlers (identified by their `shutdownSync` call) right
 * after they are added. The "exit" listener (sync persist, 811-814) is kept.
 * ponytail: matches on handler source text; breaks if the SDK renames shutdownSync (the unit test uses the same shape).
 */
function dropPixelSignalHandlers(): () => void {
  const onNew = (event: string | symbol, fn: unknown) => {
    if ((event !== "SIGINT" && event !== "SIGTERM") || typeof fn !== "function") return;
    if (!/shutdownSync/.test(Function.prototype.toString.call(fn))) return;
    queueMicrotask(() => process.removeListener(event, fn as (...args: unknown[]) => void));
  };
  process.on("newListener", onNew);
  return () => {
    // Leave the watcher in until the handlers were surely added or start() ended.
    process.removeListener("newListener", onNew);
  };
}

export interface GravityContextGetter {
  (): string | undefined;
  /** Load the SDK/pixel if it has not started yet; resolves once the pixel session is available (start() keeps running in the background). */
  whenReady?: () => Promise<void>;
  /** Update the user id carried in the Gravity context after an in-session account switch. */
  updateToken?: (jwt: string) => void;
  /** Reset visitor/session identity and reload the pixel for a new account. */
  reset?: (jwt: string) => void;
}

interface StartGravityPixelOptions {
  /** Wait for the first context request (ads /ads/next) instead of loading at CLI startup. */
  defer?: boolean;
}

/**
 * Starts the pixel in the background and returns a getter for the
 * base64url-encoded Gravity context (undefined until the SDK has loaded,
 * or if the result is over the header size cap; before the pixel has a session it uses a local session id). Returns
 * undefined when disabled via FREEPI_NO_GRAVITY_PIXEL=1. Never throws.
 */
export function startGravityPixel(
  jwt: string,
  storageDir: string,
  env: NodeJS.ProcessEnv = process.env,
  load: () => Promise<GravitySdk> = () => import("@gravity-ai/api"),
  options: StartGravityPixelOptions = {},
): GravityContextGetter | undefined {
  if (gravityPixelDisabled(env)) return undefined;
  try {
    // The SDK writes visitor/session ids with default modes; keep the whole directory private to this user.
    mkdirSync(storageDir, { recursive: true, mode: 0o700 });
    chmodSync(storageDir, 0o700);
  } catch {
    // best effort; pixel failures never block startup
  }
  const userId = userIdFromJwt(jwt);
  if (!userId) return undefined;
  let userHash: string | undefined = createHash("sha256").update(userId).digest("hex");

  let sdk: GravitySdk | undefined;
  let pixel: ReturnType<GravitySdk["gravityPixel"]> | undefined;
  let ready: Promise<void> | undefined;
  let generation = 0;
  let fallbackSessionId = randomUUID();
  // start() sets the Gravity session before its initial network POST, but the POST itself has no
  // timeout. Wait briefly for the session so the first /ads/next carries the real Gravity ids,
  // without ever waiting for the network request to finish.
  const PIXEL_SESSION_WAIT_MS = 250;
  const waitForPixelSession = (p: ReturnType<GravitySdk["gravityPixel"]>, started: Promise<unknown>) =>
    new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = Date.now() + PIXEL_SESSION_WAIT_MS;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      const check = () => {
        if (done) return;
        try {
          if (p.getSessionId()) return finish();
        } catch {
          return finish();
        }
        if (Date.now() >= deadline) return finish();
        timer = setTimeout(check, 5);
      };
      void started.then(finish, finish);
      check();
    });
  const begin = (): Promise<void> => {
    if (ready) return ready;
    const gen = ++generation;
    ready = (async () => {
      try {
        const loaded = await load();
        if (gen !== generation) return;
        sdk = loaded;
        const p = sdk.gravityPixel({ pixelId: GRAVITY_PIXEL_ID, appName: "free-pi", storageDir });
        pixel = p;
        // Fire-and-forget: a hung network call (the SDK's start() POSTs with no timeout) cannot delay startup or ads.
        // Keep the listener watcher until start settles: a 30s deadline could miss handlers added later and let
        // the SDK's SIGINT handler call process.exit(0), bypassing pi's terminal restore.
        const stopWatching = dropPixelSignalHandlers();
        let started: Promise<unknown>;
        try {
          started = Promise.resolve(p.start());
        } catch {
          stopWatching();
          if (gen === generation) pixel = undefined;
          return;
        }
        void started
          .catch(() => {
            if (gen === generation) pixel = undefined;
          })
          .finally(stopWatching);
        await waitForPixelSession(p, started);
      } catch {
        if (gen === generation) pixel = undefined;
      }
    })();
    return ready;
  };
  if (!options.defer) void begin();

  // Until the pixel has a session (or if it fails), the context still goes out with a local session id, so
  // Gravity gets the SDK's device info from the first ad request instead of an empty device.
  const getter = (() => {
    if (!ready) void begin();
    try {
      if (!sdk) return undefined;
      const sessionId = pixel?.getSessionId();
      const ctx = !userHash
        ? sdk.gravityContext({ sessionId: sessionId || fallbackSessionId, user: { userId: "" } })
        : sessionId && pixel
          ? sdk.gravityContext({
              sessionId,
              user: {
                userId: userHash,
                gruid: pixel.getVisitorId(),
                grclid: pixel.getClickId(),
                graid: pixel.getGraid(),
              },
            })
          : sdk.gravityContext({ sessionId: fallbackSessionId, user: { userId: userHash } });
      const encoded = Buffer.from(JSON.stringify(ctx)).toString("base64url");
      return encoded.length <= GRAVITY_CONTEXT_MAX_BYTES ? encoded : undefined;
    } catch {
      return undefined;
    }
  }) as GravityContextGetter;
  getter.whenReady = begin;
  getter.updateToken = (nextJwt: string) => {
    const nextUser = userIdFromJwt(nextJwt);
    const nextHash = nextUser ? createHash("sha256").update(nextUser).digest("hex") : undefined;
    if (nextHash === userHash) return;
    // A different account (or an anonymous token) must not inherit the previous identity or visitor/session ids.
    userHash = nextHash;
    fallbackSessionId = randomUUID();
    sdk = undefined;
    pixel = undefined;
    ready = undefined;
    void begin();
  };
  getter.reset = getter.updateToken;
  return getter;
}
