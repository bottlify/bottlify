// two tops by turns: F of `blocks` blocks with x87, called at top 0 and at top 7
const [,, root, blocksArg, tops = '2', every = '1'] = process.argv; const blocks = +blocksArg;
const { createMachine } = await import(`${root}/modules/cork/src/machine.js`);
const le = v=>[v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
const F = 0x4000, MAIN = 0x1000;
// F: fld1; then blocks of: test ebx, 1 << k; jz +2; fadd st0, st0 (d8 c0)...; fstp [0x9000]; ret
const f = [0xd9, 0xe8]; for (let k = 0; k < blocks; k++) f.push(0xf7, 0xc3, ...le(1 << (k % 20)), 0x74, 0x02, 0xd8, 0xc0); f.push(0xd9, 0x1d, ...le(0x9000), 0xc3);
const call = at=>[0xe8, ...le(F - (at + 5))];
// MAIN: mov ecx, n; L: inc ebx; call F; [every-th turn: fld1 x (tops-1) each with a call]; dec ecx; jnz L; hlt
const n = 0x7fffffff; const m = [0xb9, ...le(n)]; const L = MAIN + m.length; m.push(0x43); m.push(...call(MAIN + m.length));
let skip = -1; if (+every > 1) { m.push(0xf7, 0xc3, ...le(+every - 1), 0x0f, 0x85, 0, 0, 0, 0); skip = m.length; }
for (let t = 1; t < +tops; t++) { m.push(0xd9, 0xe8); m.push(...call(MAIN + m.length)); }
for (let t = 1; t < +tops; t++) m.push(0xdd, 0xd8);
if (skip >= 0) m.splice(skip - 4, 4, ...le(m.length - skip));
m.push(0x49, 0x0f, 0x85, ...le(L - (MAIN + m.length + 7)), 0xf4);
const made = []; const M = WebAssembly.Module; WebAssembly.Module = new Proxy(M, { construct(t, a){ made.push(a[0].byteLength ?? a[0].length); return new M(...a); } });
const x = createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 14, worker: false, leafBlocks: 1, leafCalls: false } }); x.load(MAIN, m); x.load(F, f); x.setReg('esp', 0x80000); x.setReg('eip', MAIN);
for (const upto of [10_000, 100_000, 1_000_000, 10_000_000]) { const was = x.__done ?? 0; const t = performance.now(); const r = await x.run({ maxInstructions: upto - was }); x.__done = upto; const d = x.diagnostics(); console.log(`${root.split('/').pop()} blocks ${blocks} tops ${tops} every ${every} to ${upto}: not translated ${upto - Math.min(upto, d.retired)} regions ${d.regions} wasm made KB ${(made.reduce((a, b)=>a + b, 0) / 1024).toFixed(1)}`); }
process.exit(0);
