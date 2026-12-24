import { readFileSync } from 'node:fs'; import { basename } from 'node:path';
const [,, root, exe, args, file] = process.argv; const { createApp } = await import(`${root}/modules/core/src/app.js`);
const M_ = WebAssembly.Module; let kb = 0, n = 0; WebAssembly.Module = new Proxy(M_, { construct(t, a){ kb += a[0].byteLength / 1024; n++; return new M_(...a); } });
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } }, ...file ? { storage: ()=>[{ path: basename(file), bytes: new Uint8Array(readFileSync(file)) }] } : {} });
const t = performance.now(); const code = await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER });
const d = app.diagnostics().find(l=>l.name === 'cpu').metrics.cork;
console.log(basename(exe), args, 'exit', code >>> 0, 'ms', (performance.now() - t) | 0, 'regions', d.regions, 'modules', n, 'compiled KB', kb | 0, 'sheds', d.sheds, 'shed', d.shed, 'held KB', ((d.held?.bytes ?? d.moduleHeldBytes ?? d.heldModuleBytes ?? 0) / 1024) | 0, 'dead KB', ((d.entered?.dead ?? 0) / 1024) | 0, JSON.stringify(Object.fromEntries(Object.entries(d).filter(([k, v])=>typeof v === 'number' && /held|relink/i.test(k)))));
process.exit(0);
