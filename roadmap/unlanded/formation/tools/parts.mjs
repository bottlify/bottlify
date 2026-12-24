// of the wasm modules a run makes: bytes by section, and of the code by exported region functions and the rest
import { readFileSync } from 'node:fs'; import { basename } from 'node:path';
const [,, root, exe, args, file] = process.argv; const M_ = WebAssembly.Module; const T = {}; const add = (k, n)=>{ T[k] = (T[k] ?? 0) + n; };
const parse = b=>{ let p = 8; const u = ()=>{ let r = 0, s = 0, x; do { x = b[p++]; r |= (x & 127) << s; s += 7; } while (x & 128); return r >>> 0; };
  let imported = 0; const names = new Map(); add('modules', 1);
  while (p < b.length) { const id = b[p++], len = u(), end = p + len; add(`section ${id}`, len);
    if (id === 2) { for (let n = u(); n > 0; n--) { const w = u(); p += w; const l = u(); p += l; const k = b[p++]; if (k === 0) { u(); imported++; } else if (k === 1) { p++; const f = u(); u(); if (f & 1) u(); } else if (k === 2) { const f = u(); u(); if (f & 1) u(); } else if (k === 3) { p += 2; } } p = end; }
    else if (id === 7) { for (let n = u(); n > 0; n--) { const l = u(); const name = Buffer.from(b.subarray(p, p + l)).toString(); p += l; const k = b[p++]; const i = u(); if (k === 0) names.set(i, name); } }
    else if (id === 10) { const n = u(); for (let i = 0; i < n; i++) { const l = u(); p += l; const name = names.get(i + imported); const k = name === undefined ? 'code: not exported' : /^r\d+$/.test(name) ? 'code: regions' : `code: ${name}`; add(k, l); add(k + ' functions', 1); } }
    p = end; } };
WebAssembly.Module = new Proxy(M_, { construct(t, a){ try { parse(new Uint8Array(a[0].buffer ?? a[0], a[0].byteOffset ?? 0, a[0].byteLength)); } catch (e) { add('failed ' + e.message, 1); } return new M_(...a); } });
const { createApp } = await import(`${root}/modules/core/src/app.js`);
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER }); console.log(basename(exe), args, Object.entries(T).sort((a, b)=>b[1] - a[1]).map(([k, v])=>`${k} ${v}`).filter(x=>/section|regions|not exp|modules|code: f |transfer/.test(x)).join("; ")); process.exit(0);
