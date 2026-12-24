// blocks compiled again, by why
import { readFileSync } from 'node:fs'; import { basename } from 'node:path';
const [,, root, exe, args, file] = process.argv; const { createApp } = await import(`${root}/modules/core/src/app.js`);
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER });
const made = globalThis.__made ?? []; const compiled = new Map(), last = new Map(), callee = new Map(); const by = {}; let all = 0, again = 0;
const add = (k, share)=>{ const o = by[k] ??= { blocks: 0, kb: 0, regions: new Set() }; o.blocks++; o.kb += share; return o; };
made.forEach((r, i)=>{ const starts = r.starts ?? last.get(r.entry)?.starts ?? [r.entry]; const before = last.get(r.entry); const share = r.wasm / 1024 / starts.length;
  const held = compiled.has(r.entry);
  for (const s of starts) { all++; if (!compiled.has(s)) { add('anew', share).regions.add(i); continue; } again++;
    let k; if (r.kind === 'relink' || r.kind === 'merge') k = `${r.kind}: the same region moved`;
    else if (before && new Set(before.starts).has(s)) k = `${r.kind}: the region at this entry held it already`;
    else if (r.own && !r.own.has(s)) k = `${r.kind}: a callee formed in, held elsewhere`;
    else if (held) k = `${r.kind}: entry inside another region, its own function's code`;
    else k = `${r.kind}: entry new, runs into held code of its own function`;
    add(k, share).regions.add(i); }
  for (const s of starts) compiled.set(s, (compiled.get(s) ?? 0) + 1); last.set(r.entry, { ...r, starts }); });
console.log(basename(exe), args, 'regions', made.length, 'blocks', all, 'again', again, `${(100 * again / all).toFixed(0)} %`, 'KB', (made.reduce((s, r)=>s + r.wasm, 0) / 1024) | 0);
for (const [k, o] of Object.entries(by).sort((a, b)=>b[1].blocks - a[1].blocks)) console.log(String(o.blocks).padStart(8), 'blocks', o.kb.toFixed(0).padStart(6), 'KB', String(o.regions.size).padStart(5), 'regions ', k);
process.exit(0);
