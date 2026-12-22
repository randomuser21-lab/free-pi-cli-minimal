import { describe, expect, test } from "bun:test";
import { checkClientVersion } from "../src/update-check";

function fakeFetch(handler: () => Response | Promise<Response>): typeof fetch {
  return (async () => handler()) as unknown as typeof fetch;
}

describe("checkClientVersion", () => {
  test("block: cli version below min", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.2.0", latest: "0.3.0" }));
    // The block carries `min` and `latest`, so the update
    // message downstream can name the running and required versions.
    expect(await checkClientVersion("https://api.test", "0.1.0", fetchImpl)).toEqual({
      action: "block",
      latest: "0.3.0",
      min: "0.2.0",
    });
  });

  test("notice: cli version between min and latest", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.2.0", fetchImpl)).toEqual({
      action: "notice",
      latest: "0.3.0",
    });
  });

  test("ok: cli version at or above latest", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({ action: "ok" });
  });
});

describe("checkClientVersion failures", () => {
  test("network error, non-200 and malformed body are flagged failed, never thrown", async () => {
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.1.0", boom)).toEqual({ action: "ok", failed: true });
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.1.0",
        fakeFetch(() => new Response("x", { status: 503 })),
      ),
    ).toEqual({ action: "ok", failed: true });
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.1.0",
        fakeFetch(() => Response.json({ nope: 1 })),
      ),
    ).toEqual({ action: "ok", failed: true });
    // JSON.parse turns 1e999 into Infinity; the old zod schema rejected it.
    const infiniteExperiment = new Response(
      '{"min":"0.1.0","latest":"0.3.0","experiments":{"x":{"variant":"treatment","recent_hours":1e999}}}',
    );
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.1.0",
        fakeFetch(() => infiniteExperiment),
      ),
    ).toEqual({ action: "ok", failed: true });
  });

  test("a hung server times out (short injected timeout)", async () => {
    const hang = ((_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) =>
        init.signal!.addEventListener("abort", () => rej(new Error("aborted"))),
      )) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.1.0", hang, null, 20)).toEqual({
      action: "ok",
      failed: true,
    });
  });
});
