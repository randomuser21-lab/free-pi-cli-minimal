// Prototypes à comportement identique : (1) /me lancé tout de suite, rendu en ordre, non attendu ; (2) pub de lancement non attendue ; (3) /me partagé entre les deux gardes.
import { makeSession, startStub, med } from "./harness";
import { fetchMe } from "/tmp/pi-sdk-MHgxqx/repo/src/vendor/pi-ads/api";
import { renderMeter } from "/tmp/pi-sdk-MHgxqx/repo/src/vendor/pi-ads/meter";
import { createSavedCreditsGuard } from "/tmp/pi-sdk-MHgxqx/repo/src/saved-credits";
import { createBigTurnGuard } from "/tmp/pi-sdk-MHgxqx/repo/src/big-turn";
const theme = { fg: (_: string, t: string) => t };
for (const patched of [false, true]) for (const d of [150, 300]) {
  const st = startStub({ meDelay: d, toolTurns: 10 }); const { session, runner } = await makeSession(st.url); let writes = 0;
  const ui: any = { ...runner.getUIContext(), theme, setStatus: () => { writes++; }, setWidget: () => {}, notify: () => {} };
  await session.bindExtensions({ uiContext: ui, mode: "print" }); const errors: any[] = []; runner.onError((e: any) => errors.push(e.error));
  let tail: Promise<unknown> = Promise.resolve();
  if (patched) { const ext = runner.extensions.find((e: any) => e.path.includes("free-pi-ads>")); const deps = { baseUrl: st.url, getToken: () => "t" };
    ext.handlers.set("turn_end", [(_e: any, c: any) => { const p = fetchMe(deps); tail = tail.then(async () => { const me = await p; if (me) await renderMeter(deps, c, { me }); }).catch(() => {}); }]); }
  st.reset(); writes = 0; const t0 = performance.now(); await session.prompt("go"); const wall = performance.now() - t0; await tail; await new Promise((r) => setTimeout(r, 20));
  console.log(`(1) ${patched ? "prototype" : "actuel   "} /me=${d}ms, 11 requêtes LLM : ${wall.toFixed(0)}ms, appels /me=${st.counts["/me"]}, écritures statut=${writes}, erreurs=${errors.length}`); session.dispose(); st.server.stop(true);
}
for (const patched of [false, true]) { const st = startStub({ meDelay: 150, adsDelay: 1000, toolTurns: 0 }); const { session, runner } = await makeSession(st.url);
  if (patched) { const ext = runner.extensions.find((e: any) => e.path.includes("free-pi-ads>")); const [o] = ext.handlers.get("session_start"); ext.handlers.set("session_start", [(e: any, c: any) => { void o(e, c); }]); }
  const t = performance.now(); await session.bindExtensions({}); const b = performance.now() - t; await session.prompt("x"); const c = st.log.find((l) => l.path.includes("chat"))!.t - t; await new Promise((r) => setTimeout(r, 1200));
  console.log(`(2) ${patched ? "prototype" : "actuel   "} /ads/next=1000ms : session_start ${b.toFixed(0)}ms, 1re requête LLM à ${c.toFixed(0)}ms, appels pub=${st.counts["/ads/next"]}`); session.dispose(); st.server.stop(true); }
{ const D = 150; const st = startStub({ meDelay: D, toolTurns: 0 }); const id = "deepseek/deepseek-v4-flash"; const models = [{ id, name: "x", access: "premium_only", tier: "premium", input_credits_per_mtok: 1000, output_credits_per_mtok: 1000 }] as any;
  let shared: Promise<any> | undefined, at = 0; const me = () => { if (!shared || Date.now() - at > 2000) { at = Date.now(); shared = fetch(`${st.url}/me`, { headers: { Authorization: "Bearer t" }, signal: AbortSignal.timeout(5000) }).then((r) => r.ok ? r.json() : undefined).catch(() => undefined); } return shared; };
  const { session } = await makeSession(st.url, 0, 0, { models, savedCredits: createSavedCreditsGuard({ providerName: "free-pi", models: () => models, getBalances: me, readMode: () => "ask", setAuto: () => true }), bigTurn: createBigTurnGuard({ providerName: "free-pi", models: () => models, getBalance: async () => (await me())?.premium_credits }) });
  const g: number[] = []; for (let i = 0; i < 7; i++) { shared = undefined; st.reset(); const t = performance.now(); await session.prompt("salut"); g.push(st.log.find((l) => l.path.includes("chat"))!.t - t); }
  console.log(`(3) prototype /me partagé, premium, /me=${D}ms : Entrée → LLM médiane ${med(g).toFixed(0)}ms (actuel mesuré par e2e-start.ts : ~313ms)`); session.dispose(); st.server.stop(true); }
process.exit(0);
