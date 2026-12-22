// Temps réel : D secondes de streaming (1 delta / 10 ms) ou d'attente du modèle ; CPU process, images, octets.
import { make, asst, longMd } from "./harness";
const [N, kind, variant] = [Number(process.argv[2]), process.argv[3], process.argv[4] ?? "base"]; const D = Number(process.argv[5] ?? 6);
const h = await make(N); const { mode, tui, term, emit } = h;
let frames = 0, tR = 0; const dr = tui.doRender; tui.doRender = function () { const t = performance.now(); dr.call(this); tR += performance.now() - t; frames++; };
if (variant.includes("coalesce")) {
  const orig = mode.handleEvent; let pend: any, timer: any, last = 0;
  const flush = async () => { clearTimeout(timer); timer = undefined; const e = pend; pend = undefined; if (e) { last = performance.now(); await orig(e); } };
  mode.handleEvent = async (e: any) => {
    if (e.type !== "message_update") { if (pend) await flush(); return orig(e); }
    pend = e; const el = performance.now() - last;
    if (el >= 80) return flush(); timer ??= setTimeout(flush, 80 - el);
  };
}
const mi = /min(\d+)/.exec(variant); if (mi) { const B = Object.getPrototypeOf((await import("@earendil-works/pi-tui")).TuiAltScreen); B.MIN_RENDER_INTERVAL_MS = Number(mi[1]); }
await emit({ type: "agent_start" }); await emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
await h.runner.emit({ type: "before_provider_request", payload: {} });
await new Promise((r) => setTimeout(r, 500)); Bun.gc(true);
const full = longMd(200000); let len = Number(process.argv[6] ?? 0); let deltas = 0;
const m = asst([{ type: "thinking", thinking: "" }, { type: "text", text: "" }]);
if (kind !== "attente") await mode.handleEvent({ type: "message_start", message: m });
const c0 = process.cpuUsage(), b0 = term.bytes, w0 = term.writes; frames = 0; tR = 0; const t0 = performance.now();
let next = t0;
while (performance.now() - t0 < D * 1000) {
  if (kind === "attente") { await new Promise((r) => setTimeout(r, D * 1000)); break; }
  next += 10; const wait = next - performance.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  deltas++; len += 12;
  const msg = kind === "reflexion" ? asst([{ type: "thinking", thinking: full.slice(0, len) }]) : asst([{ type: "thinking", thinking: "x" }, { type: "text", text: full.slice(0, len) }]);
  if (variant !== "temoin") await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: { type: "text_delta" } });
}
const el = (performance.now() - t0) / 1000, c = process.cpuUsage(c0);
console.log(JSON.stringify({ N, kind, variant, src: process.env.SRC ?? "./src", deltas, len, cpu_pct: +((c.user + c.system) / 1e4 / el).toFixed(1), images_s: +(frames / el).toFixed(1), rendu_ms_par_image: +(tR / frames).toFixed(2), rendu_pct: +(tR / el / 10).toFixed(1), octets_s: Math.round((term.bytes - b0) / el) }));
process.exit(0);
