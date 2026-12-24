import { basename } from 'node:path'; import { readFileSync } from 'node:fs';
const [,, root, exe, args] = process.argv; const { createApp } = await import(`${root}/modules/core/src/app.js`);
const M = WebAssembly.Module; const sizes = []; WebAssembly.Module = new Proxy(M, { construct(t, a){ sizes.push(a[0].byteLength); return new M(...a); } });
const app = await createApp({ executable: new Uint8Array(readFileSync(exe)), exitNotice: false, commandLine: `p.exe ${args}`, memorySize: 2 ** 30, cork: { config: { clock: 'virtual', ...JSON.parse(process.env.CORK ?? '{}') } } });
await app.run({ timeoutMs: 3600000, maxTurns: Number.MAX_SAFE_INTEGER }); console.log(basename(exe), args, 'modules', sizes.length, 'KB', (sizes.reduce((a, b)=>a + b, 0) / 1024) | 0, sizes.map(x=>(x / 1024) | 0).filter(x=>x > 5).join(' ')); process.exit(0);
