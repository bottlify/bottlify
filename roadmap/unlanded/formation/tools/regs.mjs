// regions live at the end: entry, blocks, instructions, and which hold given addresses; mechanisms per slice
import { readFileSync } from 'node:fs';
const [,, root, bits, name] = process.argv;
const { createCorkHost } = await import(`${root}/modules/core/src/layers/cpu/internal/cork-host.js`);
const { testAccount } = await import(`${root}/modules/core/src/layers/cpu/testing.fixture.js`);
const engine = await import(`${root}/modules/cork/src/index.js`);
const host = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20, trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x800000, cork: { blockProfile: true, sliceMs: Infinity, ...JSON.parse(process.env.CORK ?? '{}') }, ...bits === '64' ? { bits: 64 } : {} });
host.writePhysical(0x401000, readFileSync(`${root}/modules/cork/bench/micro/images${bits === '64' ? '64' : ''}/${name}.bin`));
const v = new Uint8Array(4); new DataView(v.buffer).setUint32(0, 0x401000, true); host.writePhysical(0x7000, v);
let was = {}; const N = Number(process.env.N ?? 8);
for (let i = 0; i < N; i++) { host.runSlice(100000); while (!host.halted()) { await host.cork().translatePending(); host.runSlice(100000); }
  const m = host.cork().diagnostics().mechanisms; const d = Object.entries(m).filter(([k, x])=>Number(x) - Number(was[k] ?? 0) > 50).map(([k, x])=>`${k} ${Number(x) - Number(was[k] ?? 0)}`); was = { ...m }; if (i < 2 || i === N - 1) console.log(name, i, d.join(', ')); }
const p = host.cork().regionProfile?.() ?? host.cork().profile?.(); console.log(Object.keys(host.cork()).filter(k=>/rofile|egion/.test(k)).join(' '));
if (Array.isArray(p)) for (const r of p.slice(0, 12)) console.log(JSON.stringify(r).slice(0, 200));
process.exit(0);
