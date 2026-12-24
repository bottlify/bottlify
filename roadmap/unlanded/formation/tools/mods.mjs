// real batches of the Lua run taken as modules: what each step costs a module, by its regions
import { readFileSync } from 'node:fs'; import { basename } from 'node:path';
const [,, root, exe, args, file] = process.argv;
const sizes = []; const T = { module: 0, instance: 0, n: 0, set: 0, sets: 0, bytes: 0 }; const by = new Map();
const M = WebAssembly.Module, I = WebAssembly.Instance; const now = ()=>performance.now();
WebAssembly.Module = new Proxy(M, { construct(t, a){ const s = now(); const m = new M(...a); const d = now() - s; T.module += d; T.n++; sizes.push(a[0].byteLength ?? a[0].length); T.bytes += a[0].byteLength ?? a[0].length; by.set(m, d); return m; } });
WebAssembly.Instance = new Proxy(I, { construct(t, a){ const s = now(); const i = new I(...a); T.instance += now() - s; return i; } });
const set = WebAssembly.Table.prototype.set; WebAssembly.Table.prototype.set = function (...a){ const s = now(); set.apply(this, a); T.set += now() - s; T.sets++; };
const { createApp } = await import(`${root}/modules/core/src/app.js`);
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
const t = now(); await app.run({ timeoutMs: 100000, maxTurns: Number.MAX_SAFE_INTEGER });
const xs = [...by.entries()].map(([, d], i)=>[sizes[i] / 1024, d]).slice(20), N = xs.length, mx = xs.reduce((s, x)=>s + x[0], 0) / N, my = xs.reduce((s, x)=>s + x[1], 0) / N; const b = xs.reduce((s, x)=>s + (x[0] - mx) * (x[1] - my), 0) / xs.reduce((s, x)=>s + (x[0] - mx) ** 2, 0); const small = xs.filter(x=>x[0] < 12).map(x=>x[1]).sort((p, q)=>p - q); console.log("fixed ms", (my - b * mx).toFixed(3), "ms a KB", b.toFixed(4), "modules under 12 KB", small.length, "median ms", small[small.length >> 1].toFixed(3));
console.log('run ms', (now() - t) | 0, 'modules', T.n, 'KB', T.bytes >> 10, 'new Module ms', T.module.toFixed(0), 'Instance ms', T.instance.toFixed(0), 'table sets', T.sets, 'ms', T.set.toFixed(1));
process.exit(0);
