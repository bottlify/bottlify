// of the live regions, those whose whole code another live region holds
import { readFileSync } from 'node:fs'; import { basename } from 'node:path';
const [,, root, exe, args, file] = process.argv; const { createApp } = await import(`${root}/modules/core/src/app.js`);
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
const M_ = WebAssembly.Module; globalThis.__kb = 0; WebAssembly.Module = new Proxy(M_, { construct(t, a){ globalThis.__kb += a[0].byteLength; return new M_(...a); } });
const t0 = performance.now();
await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER, onTurn: undefined }); const D = app.diagnostics().find(l=>l.name === 'cpu').metrics.cork;
const live = globalThis.__live ?? [], held = globalThis.__held ?? [];
const size = r=>r.starts.reduce((s, [a, b])=>s + b - a, 0); const key = r=>`${r.entry}/${r.top}`;
const share = new Map(); let dead = 0, all = 0; const by = new Map(live.map(r=>[key(r), r]));
for (const h of held) { all += h.bytes; const mine = h.entries.map(([e, t])=>by.get(`${e}/${t}`)).filter(Boolean); const lives = h.functions ? h.bytes * Math.min(1, h.entries.length / h.functions) : h.bytes; dead += h.bytes - lives; const w = mine.reduce((s, r)=>s + size(r), 0) || 1; for (const r of mine) share.set(r, lives * size(r) / w); }
for (const limit of [0.5, 0.75]) { const l = held.map(h=>({ bytes: h.bytes, live: h.functions ? Math.min(1, h.entries.length / h.functions) : 0 })).filter(h=>h.live <= limit && h.live > 0); console.log(`  modules at most ${limit} live:`, l.length, 'of', held.length, 'KB', (l.reduce((s, h)=>s + h.bytes, 0) / 1024) | 0, 'would free', (l.reduce((s, h)=>s + h.bytes * (1 - h.live), 0) / 1024) | 0, 'KB and compile again', (l.reduce((s, h)=>s + h.bytes * h.live, 0) / 1024) | 0, 'KB'); }
const holders = new Map(); live.forEach(r=>r.starts.forEach(([a, b])=>{ const l = holders.get(a) ?? []; l.push([r, b]); holders.set(a, l); }));
let total = 0, distinct = 0; for (const l of holders.values()) { distinct += Math.max(...l.map(([r, b])=>b)) ; } 
const covers = (b, a)=>b !== a && (b.top === -1 || b.top === a.top || a.top === -1 && b.top === -1);
const gone = new Set(); const whole = [];
for (const a of [...live].sort((x, y)=>size(x) - size(y))) {
  const c = (holders.get(a.entry) ?? []).map(([r])=>r).filter(b=>covers(b, a) && !gone.has(b) && a.starts.every(([s])=>b.starts.some(([t])=>t === s)));
  if (c.length) { gone.add(a); whole.push(a); } }
const kb = l=>(l.reduce((s, r)=>s + (share.get(r) ?? 0), 0) / 1024).toFixed(0);
const guest = live.reduce((s, r)=>s + size(r), 0), once = [...holders].reduce((s, [a, l])=>s + Math.max(...l.map(([, b])=>b - a)), 0);
const t_ = new Map(); live.forEach(r=>{ if (r.top >= 0) { const l = t_.get(r.entry) ?? new Set(); l.add(r.top); t_.set(r.entry, l); } }); console.log("  x87 regions", live.filter(r=>r.top >= 0).length, "entries", t_.size, "at more than one top", [...t_.values()].filter(l=>l.size > 1).length, "extra KB", kb(live.filter(r=>r.top >= 0 && [...t_.get(r.entry)][0] !== r.top)));
console.log(basename(exe), args, 'live', live.length, 'held KB', (all / 1024) | 0, 'dead functions KB', (dead / 1024) | 0, 'guest bytes', guest, 'once', once, `repeated ${(100 * (guest - once) / guest).toFixed(0)} %`);
console.log('  wholly inside another:', whole.length, 'regions', kb(whole), 'KB; never entered', whole.filter(r=>!r.ever).length, kb(whole.filter(r=>!r.ever)), 'KB');
console.log('  take over', JSON.stringify(globalThis.__take), 'compiled KB', (globalThis.__kb / 1024) | 0);
console.log('  all never entered:', live.filter(r=>!r.ever).length, kb(live.filter(r=>!r.ever)), 'KB');
if (D.copies) console.log('  copies, guest bytes:', D.copies.bytes, 'once', D.copies.distinct, Object.entries(D.copies.copies).map(([k, v])=>`${k} ${v.bytes}`).join(', '), 'starts within', JSON.stringify(D.copies.within));
process.exit(0);
