// causes of compiles: per address, how many times and by which cause
import { readFileSync } from 'node:fs'; import { join, basename } from 'node:path';
const [,, root, exe, args, file] = process.argv;
const { createApp } = await import(`${root}/modules/core/src/app.js`);
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
const code = await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER });
const made = globalThis.__made ?? [];
const last = new Map(); const compiled = new Map(); // block start -> causes list
const stopped = new Set(); const by = {};
const add = (k, blocks, again, wasm)=>{ const o = by[k] ??= { regions: 0, blocks: 0, again: 0, wasm: 0 }; o.regions++; o.blocks += blocks; o.again += again; o.wasm += wasm; };
for (const [cause, entry, starts0, , wasm, stops] of made) {
  const starts = starts0 ?? last.get(entry) ?? [entry]; last.set(entry, starts);
  let again = 0; for (const s of starts) if (compiled.has(s)) again++;
  const k = cause !== 'first' ? cause : stopped.has(entry) ? 'first, at a stop' : compiled.has(entry) ? 'first, entry held' : again ? 'first, blocks held' : 'first, all new';
  add(k, starts.length, again, wasm);
  for (const s of starts) { if (!compiled.has(s)) compiled.set(s, []); compiled.get(s).push(k); }
  for (const s of stops) stopped.add(s);
}
const times = {}; for (const l of compiled.values()) times[Math.min(l.length, 6)] = (times[Math.min(l.length, 6)] ?? 0) + 1;
console.log(basename(exe), args, 'exit', code >>> 0, 'compiles', made.length, 'distinct blocks', compiled.size, 'blocks compiled', [...compiled.values()].reduce((a, l)=>a + l.length, 0), 'by times', JSON.stringify(times), 'stops', stopped.size, 'stops later an entry', [...stopped].filter(s=>last.has(s)).length, 'in a region', [...stopped].filter(s=>compiled.has(s)).length);
for (const [k, o] of Object.entries(by)) console.log('  ', k.padEnd(20), String(o.regions).padStart(6), 'regions', String(o.blocks).padStart(7), 'blocks', String(o.again).padStart(6), 'of them compiled before', (o.wasm / 1024).toFixed(0).padStart(7), 'KB wasm');
process.exit(0);
