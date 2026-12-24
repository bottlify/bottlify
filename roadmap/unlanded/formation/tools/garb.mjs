// allocation by site over a run with a translator worker-like path: formBatch + relinkBatch called on the main thread
import { readFileSync } from 'node:fs'; import { basename } from 'node:path'; import { Session } from 'node:inspector/promises';
const [,, root, exe, args, file] = process.argv; const { createApp } = await import(`${root}/modules/core/src/app.js`);
const s = new Session(); s.connect(); await s.post('HeapProfiler.enable');
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual' } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
await s.post('HeapProfiler.startSampling', { samplingInterval: 1024, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER });
const { profile } = await s.post('HeapProfiler.stopSampling');
const cpu = app.diagnostics().find(l=>l.name === 'cpu').metrics.cork; const n = cpu.regions;
const sites = new Map(); const pos = new Map(); let all = 0;
const walk = (node, name)=>{ const f = node.callFrame; const mine = f.url ? `${f.url.replace(/.*modules\//, '')}:${f.lineNumber + 1} ${f.functionName || '(anon)'}` : name; all += node.selfSize; sites.set(mine, (sites.get(mine) ?? 0) + node.selfSize); node.children.forEach(c=>walk(c, mine)); };
walk(profile.head, '(root)');
const cork = [...sites].filter(([k])=>k.startsWith('cork/src/')); const sum = cork.reduce((a, [, b])=>a + b, 0);
console.log(basename(exe), 'regions live', n, 'all MB', (all / 1e6).toFixed(1), 'cork MB', (sum / 1e6).toFixed(1));
for (const [k, b] of cork.sort((a, b)=>b[1] - a[1]).slice(0, Number(process.env.TOP ?? 32))) console.log((b / 1024).toFixed(0).padStart(8), 'KB', (100 * b / sum).toFixed(1).padStart(5), '%', k.replace('cork/src/', ''));
console.log(JSON.stringify(globalThis.__n));process.exit(0);
