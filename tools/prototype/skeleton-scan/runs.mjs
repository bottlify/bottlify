// node --import A/workspace.preload --import B/... runs.mjs bits rootA rootB [rounds]   (scratch: runs of bytes, two trees alternating)
import { pathToFileURL } from 'node:url';
import { createMemory } from '/home/user/cellar/src/index.js';
const bits = +process.argv[2], roots = process.argv.slice(3, 5), rounds = +(process.argv[5] ?? 11);
const FRAME = 0x10000, CODE = 0x20000, RAM = 64 << 20, STACK = CODE + 16 * FRAME + 0x8000;
const le = v => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255], mov = (r, v) => [0xb8 + r, ...le(v)];
const ESI = 6, EDI = 7, EAX = 0;
const R = { 32: { memcpy: [0x56,0x57,0x8b,0x7c,0x24,0x0c,0x8b,0x74,0x24,0x10,0x8b,0x4c,0x24,0x14,0x89,0xf8,0xf3,0xa4,0x5f,0x5e,0xc3],
    strlen: [0x8b,0x44,0x24,0x04,0x89,0xc1,0x80,0x38,0x00,0x74,0x03,0x40,0xeb,0xf8,0x29,0xc8,0xc3] },
  64: { memcpy: [0x56,0x57,0x48,0x89,0xc8,0x48,0x89,0xcf,0x48,0x89,0xd6,0x4c,0x89,0xc1,0xf3,0xa4,0x5f,0x5e,0xc3],
    strlen: [0x48,0x89,0xc8,0x80,0x38,0x00,0x74,0x05,0x48,0xff,0xc0,0xeb,0xf6,0x48,0x29,0xc8,0xc3] } }[bits];
const cases = []; let at = CODE;
const PLACES = { low: [0x800000, 0xa00000], high: [0x40000000, 0x50000000] };
for (const [place, [FROM, TO]] of Object.entries(PLACES)) {
  const loop = (name, n, body, routine) => { // ebx = n, ebp = turns
    const code = [...body, 0xff, 0xcd]; code.push(0x0f, 0x85, ...le(-(code.length + 6)), 0xf4);
    if (routine) { const i = body.call; const r = 0x80; code.splice(i, 4, ...le(r - (i + 4))); while (code.length < r) code.push(0xf4); code.push(...R[routine]); }
    cases.push({ name: `${place} ${name} ${n}`, n, at, code }); at += 0x1000; };
  const pts = [...mov(ESI, FROM + 0x104), ...mov(EDI, TO + 0x104)], cnt = [0x89, 0xd9];
  for (const n of [5, 16, 64]) loop('rep movsb', n, [...pts, ...cnt, 0xf3, 0xa4]);
  for (const n of [4, 16, 256]) loop('rep movsd', n, [...pts, ...cnt, 0xf3, 0xa5]);
  loop('rep movsd mixed 1-', 16, [...pts, 0x89, 0xe9, 0x83, 0xe1, 15, 0xff, 0xc1, 0xf3, 0xa5]);
  for (const n of [16, 256]) loop('rep stosd', n, [...pts, ...mov(EAX, 0x12345678), ...cnt, 0xf3, 0xab]);
  for (const n of [8, 32, 256, 4096]) {
    const b = bits === 32 ? [0x53, 0x68, ...le(FROM + 0x104), 0x68, ...le(TO + 0x104), 0xe8, 0, 0, 0, 0, 0x83, 0xc4, 12]
      : [...mov(1, TO + 0x104), ...mov(2, FROM + 0x104), 0x41, 0x89, 0xd8, 0xe8, 0, 0, 0, 0];
    b.call = bits === 32 ? 12 : 14; loop('memcpy', n, b, 'memcpy'); }
  { const b = bits === 32 ? [0x68, ...le(FROM + 0x104), 0xe8, 0, 0, 0, 0, 0x83, 0xc4, 4] : [...mov(1, FROM + 0x104), 0xe8, 0, 0, 0, 0];
    b.call = 6; loop('strlen', 24, b, 'strlen'); }
}
async function make(root) {
  const u = p => import(pathToFileURL(`${root}/modules/${p}`).href);
  const { createCorkHost } = await u('core/src/layers/cpu/internal/cork-host.js'), engine = await u('cork/src/index.js');
  const { testAccount } = await u('core/src/layers/cpu/testing.fixture.js');
  const h = createCorkHost({ memoryBudget: testAccount(), engine, bits, run: await createMemory({ memory: { hot: RAM } }),
    memorySize: RAM, space: bits === 64 ? 2 ** 34 : 2 ** 31, trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK,
    cork: { sliceMs: Infinity, hashSlots: 1 << 16, wasmInterpreter: false, hotThreshold: 1,
      helpersAlso: Object.entries(R).map(([name, code]) => ({ name, does: name, code, bits })) } });
  if (!h.back(CODE, STACK + FRAME)) throw Error('back');
  for (const [f, t] of Object.values(PLACES)) for (const b of [f, t]) { if (!h.back(b, b + 2 * FRAME)) throw Error('back data'); h.writePhysical(b, new Uint8Array(FRAME).fill(7)); h.writePhysical(b + 0x104 + 24, new Uint8Array(1)); }
  for (const c of cases) h.writePhysical(c.at, Uint8Array.from(c.code));
  const run = (c, turns) => { for (const r of ['eax','ecx','edx','esi','edi']) h.writeReg32(r, 0);
    h.writeReg32('esp', STACK); h.writeReg32('ebx', c.n); h.writeReg32('ebp', turns); h.writeReg32('eip', c.at);
    const t = performance.now(); let i = 0; do { h.runSlice(1e7); if (h.fault() || ++i > 1e5) throw Error(c.name + ' ' + JSON.stringify(h.fault())); } while (!h.halted()); return performance.now() - t; };
  return { h, run };
}
const arms = []; for (const r of roots) arms.push(await make(r));
const med = v => v.toSorted((a, b) => a - b)[v.length >> 1]; let g = { low: [], high: [] };
for (const c of cases) {
  for (const { h, run } of arms) { h.cork().noteHot(c.at); await h.cork().translatePending(); run(c, 2000); await h.cork().translatePending(); if (h.cork().entryOf(c.at) < 0) console.log('NOT TRANSLATED', c.name); }
  const per = arms.map(a => a.run(c, 20000) / 20000), turns = Math.max(2000, Math.min(4e6, Math.round(6 / Math.min(...per))));
  for (let w = 0; w < 6; w++) { for (const a of arms) a.run(c, turns); await new Promise(r => setTimeout(r, 5)); }
  const t = [[], []], ratio = []; let ins = arms.map(a => { const b = a.h.instructionCount(); a.run(c, 1000); return Math.round((a.h.instructionCount() - b) / 1000); });
  for (let r = 0; r < rounds; r++) { const o = r & 1 ? [1, 0] : [0, 1]; const x = []; for (const k of o) x[k] = arms[k].run(c, turns) * 1e6 / turns; t[0].push(x[0]); t[1].push(x[1]); ratio.push(x[1] / x[0]); }
  const s = ratio.toSorted((a, b) => a - b); g[c.name.split(' ')[0]].push(med(ratio));
  console.log(`${bits} ${c.name.padEnd(28)} ${med(t[0]).toFixed(1).padStart(7)} ${med(t[1]).toFixed(1).padStart(7)} ns  x${med(ratio).toFixed(2)} (${s[1].toFixed(2)}-${s.at(-2).toFixed(2)})  retired ${ins}`);
}
for (const [k, v] of Object.entries(g)) console.log(bits, 'geomean', k, Math.exp(v.reduce((a, x) => a + Math.log(x), 0) / v.length).toFixed(3));
process.exit(0);
