// node late-rooms.mjs tables,lend,calls 1 passes 48 : order, seed, the kind passing pieces are taken by, the most steps one lives
import '../cork/src/testing/workspace.preload.js';
const { createMemory, reserveFlags } = await import('@bottlify/cellar'); const { openRunCache } = await import('./src/process/run-cache.js'); const { flatBytesOf } = await import('./src/app.js'); const { fakeOpfs } = await import('./src/layers/filesystem/internal/opfs.fixture.js');
const engine = await import('../cork/src/index.js'); const { testAccount } = await import('./src/layers/cpu/testing.fixture.js'); const { createCorkHost, loadHostEngine } = await import('./src/layers/cpu/internal/cork-host.js');
const hot = 2 ** 30, F = 65536, M = 2 ** 20; const run = await createMemory({ memory: { hot, limit: 3 * hot, window: flatBytesOf(hot) }, threads: 8 });
const cache = await openRunCache({ memory: run.arena, pages: run.pages, store: fakeOpfs({ quota: 2 ** 34 }).root, sweepMs: Infinity });
const config = { space: 2 ** 31, memorySize: hot, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000 }; await loadHostEngine({ ...config, engine, run });
const h = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run, pageFile: cache.pageFile });
const only = reserveFlags({ onlyCopy: true, disk: 'run' }), body = new Uint8Array(F).fill(1); let n = 0; const lo = run.window.at / M;

// Passing pieces of 2 to 4 MiB lie below, then the lasting rooms are asked for, late, in every order.
const [order, seed, how] = [process.argv[2].split(','), +process.argv[3], process.argv[4]];
let x = 7919 * seed; const rnd = k=>{ x = Math.imul(x, 1103515245) + 12345 >>> 0; return (x >>> 8) % k; };
const LIFE = +(process.argv[5] ?? 12); const BIG = { tables: 16.3, lend: 16.4, calls: 8 }; const { pages } = run; let at = 0x800000 / F;
const grow = by=>{ const to = Math.min(at + by, 0x800000 / F + 12160); h.back(at * F, to * F); for (let f = at; f < to; f += 5) h.writePhysical(f * F, body.subarray(0, 64)); at = to; };
const passing = []; const piece = ()=>{ const length = 32 + rnd(33); const t = pages.takeRun(length, 1, how); t && passing.push([t.page, length, 1 + rnd(LIFE)]); };
const step = ()=>{ grow(40 + rnd(40)); for (let j = 0; j < rnd(30); j++) cache.reader.put(`t/${n++}`, body, only); if (rnd(3) > 0) piece(); for (let k = passing.length - 1; k >= 0; k--) if (--passing[k][2] === 0) { const [page, length] = passing.splice(k, 1)[0]; for (let p = page; p < page + length; p++) pages.give(p); } if (rnd(2)) run.place(F * (1 + rnd(6)), { name: 'emit' }); };
grow(1600); for (let s = 0; s < 60; s++) { step(); if (s % 10 === 0) { h.frames().settle(); await new Promise(q=>setImmediate(q)); } }
const map = ()=>{ const c = {}; let free = 0, longest = 0; for (let p = 0; p < lo * 16; p++) { const o = pages.holderOf(p); const w = o.name || o.by; c[w] = (c[w] ?? 0) + 1; free = o.by === 'free' || o.by === 'cache' ? free + 1 : 0; longest = Math.max(longest, free); } return `${JSON.stringify(c)} longest of free or cache ${(longest / 16).toFixed(1)} MiB`; };
const was = map(), held = passing.length, low = passing.filter(one=>one[0] < lo * 16).length; const got = [];
for (const name of order) { const where = run.place(Math.ceil(BIG[name] * M), { name }) / M; got.push(`${name} ${where.toFixed(0)}${where < lo ? '' : where < lo + at / 16 + 60 ? ' HOMES' : ' past'}`); for (let s = 0; s < 6; s++) step(); }
console.log(`${got.join(', ')}; passing ${held}, ${low} low; ${was}`); process.exit();
