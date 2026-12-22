// Même banc que turn.mjs avec prototype M : contexte de frontière paresseux + projection mémoïsée (copies superficielles)
const pi = await import("/tmp/pi-sdk-MHgxqx/repo/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const P = pi.SessionManager.prototype, A = pi.AgentSession.prototype;
const origB = A._buildBoundaryContext;
A._buildBoundaryContext = function (drafts, boundary) {
  if (drafts.length > 0) return origB.call(this, drafts, boundary);
  let v; const get = () => (v ??= origB.call(this, drafts, boundary)); const o = {};
  for (const k of ["contextEntries", "contextMessages", "llmMessages", "pendingMessages", "canContinue"]) Object.defineProperty(o, k, { get: () => get()[k], enumerable: true, configurable: true });
  return o;
};
const proj = P.buildSessionProjection; const memo = new WeakMap();
P.buildSessionProjection = function () {
  const m = memo.get(this); const n = this.fileEntries.length;
  if (m && m.leaf === this.leafId && m.n === n && m.arr === this.fileEntries) return { ...m.r, entries: m.r.entries.slice(), messages: m.r.messages.slice() };
  const r = proj.call(this); memo.set(this, { leaf: this.leafId, n, arr: this.fileEntries, r }); return { ...r, entries: r.entries.slice(), messages: r.messages.slice() };
};
await import("./turn.mjs");
