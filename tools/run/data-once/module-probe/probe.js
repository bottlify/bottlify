// What the thread that asks pays to compile a module of a translator's: run in a page or a worker.
async function probe(modules, calls = true) {
  const out = { agent: globalThis.navigator?.userAgent ?? process.version, rows: [] };
  const memory = new WebAssembly.Memory({ initial: 2048, maximum: 65536, shared: true });
  const median = l=>+[...l].sort((a, b)=>a - b)[l.length >> 1].toFixed(2), most = l=>+Math.max(...l).toFixed(2);
  let salt = 1;
  // Each its own bytes, as an engine may share the code of equal ones: a custom section with a number.
  const own = bytes=>{ const m = new Uint8Array(bytes.length + 8); m.set(bytes); m.set([0, 6, 1, 0x7a, salt & 255, salt >> 8 & 255, salt >> 16 & 255, 1], bytes.length); salt++; return m; };
  const shared = bytes=>{ const v = new Uint8Array(memory.buffer, 1 << 20, bytes.length); v.set(bytes); return v; };
  const imports = module=>{ const o = {}; for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) (o[from] ??= {})[name] = kind === 'memory' ? memory : kind === 'table' ? new WebAssembly.Table({ element: 'anyfunc', initial: 0 }) : kind === 'global' ? new WebAssembly.Global({ value: 'i32' }, -1) : Math.sin; return o; };
  const tick = ()=>new Promise(r=>{ const c = new MessageChannel(); c.port1.onmessage = ()=>{ c.port1.close(); r(); }; c.port2.postMessage(0); });
  // The longest the thread was away while a promise was on its way.
  const watched = async p=>{ let done = false, last = performance.now(), gap = 0; const began = last; const q = p.then(v=>{ done = true; return v; }); while (!done) { await tick(); const n = performance.now(); gap = Math.max(gap, n - last); last = n; } return { value: await q, gap, ms: performance.now() - began }; };
  for (const { n, bytes: text, length, bodies } of modules) {
    const bytes = Uint8Array.from(atob(text), c=>c.charCodeAt(0)); const R = length > 500000 ? 5 : 11;
    const row = { regions: n, bytes: length };
    for (const [name, place] of [['shared', shared], ['own', b=>b]]) {
      const sync = [], call = [], gap = [], ms = [];
      try {
        for (let i = 0; i < R; i++) { const b = place(own(bytes)); const t = performance.now(); new WebAssembly.Module(b); sync.push(performance.now() - t); await tick(); }
        for (let i = 0; i < R; i++) { const b = place(own(bytes)); const t = performance.now(); const p = WebAssembly.compile(b); call.push(performance.now() - t); const w = await watched(p); gap.push(w.gap); ms.push(w.ms); }
        row[name] = { sync: [median(sync), most(sync)], asyncCall: [median(call), most(call)], asyncGap: [median(gap), most(gap)], asyncMs: [median(ms), most(ms)] };
      } catch (e) { row[name] = String(e).slice(0, 160); }
    }
    // Whether the bytes may go as soon as `compile` returned.
    try { const b = shared(own(bytes)); const p = WebAssembly.compile(b); b.fill(0); row.bytesFreeAtOnce = await p.then(()=>true, e=>String(e).slice(0, 80)); } catch (e) { row.bytesFreeAtOnce = String(e).slice(0, 80); }
    // The first call of each function on this thread, and the second.
    const told = Error.stackTraceLimit; Error.stackTraceLimit = 0;
    const module = await WebAssembly.compile(own(bytes)); const t0 = performance.now(); const { exports } = new WebAssembly.Instance(module, imports(module)); row.instance = +(performance.now() - t0).toFixed(2);
    const first = [], second = []; const size = new Map((bodies ?? []).map(b=>[b.name, b.bytes]));
    for (const [name] of size) { const fn = exports[name]; if (!fn || !calls) continue; const a = [-1, 0, ...new Array(fn.length - 2).fill(-1)]; for (const l of [first, second]) { const t = performance.now(); try { fn(...a); } catch {} l.push(performance.now() - t); } }
    Error.stackTraceLimit = told;
    const sum = l=>+l.reduce((a, b)=>a + b, 0).toFixed(1);
    row.firstCalls = { functions: first.length, sumMs: sum(first), most: first.length ? most(first) : 0, secondSumMs: sum(second), largestBody: Math.max(0, ...size.values()) };
    out.rows.push(row);
  }
  return out;
}
globalThis.probe = probe;
