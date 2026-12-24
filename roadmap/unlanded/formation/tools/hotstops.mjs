// micro image: for each region formed, its stops, whether the old rule kept them, the entry's count, and transfers
import { readFileSync } from 'node:fs';
const [,, root, bits, name] = process.argv;
const { createCorkHost } = await import(`${root}/modules/core/src/layers/cpu/internal/cork-host.js`);
const { testAccount } = await import(`${root}/modules/core/src/layers/cpu/testing.fixture.js`);
const engine = await import(`${root}/modules/cork/src/index.js`);
const { waysOn, calleesOf } = engine.waysOn ? engine : await import(`${root}/modules/cork/src/region.js`);
const host = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20, trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x800000, cork: { blockProfile: true, sliceMs: Infinity, ...JSON.parse(process.env.CORK ?? '{}') }, ...bits === '64' ? { bits: 64 } : {} });
host.writePhysical(0x401000, readFileSync(`${root}/modules/cork/bench/micro/images${bits === '64' ? '64' : ''}/${name}.bin`));
const v = new Uint8Array(4); new DataView(v.buffer).setUint32(0, 0x401000, true); host.writePhysical(0x7000, v);
for (let i = 0; i < 8; i++) { host.runSlice(100000); while (!host.halted()) { await host.cork().translatePending(); host.runSlice(100000); } }
const d = host.cork().diagnostics(); const L = globalThis.__stops ?? [];
console.log(name, 'regions', L.length, 'TRANSFER', Number(d.mechanisms.TRANSFER));
for (const x of L) if (x.unrun.length) console.log(' ', x.eip.toString(16), 'count', x.count, 'blocks', x.blocks, 'stops', x.unrun.map(a=>a.toString(16) + (x.seen(a) ? '*' : '') + (L.some(y=>y.eip === a) ? '!' : '')).join(' '));
process.exit(0);
