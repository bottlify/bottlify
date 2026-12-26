import '../cork/src/testing/workspace.preload.js';
const { createMemory } = await import('@bottlify/cellar'); const { openRunCache } = await import('./src/process/run-cache.js'); const { fakeOpfs } = await import('./src/layers/filesystem/internal/opfs.fixture.js');
const { testAccount } = await import('./src/layers/cpu/testing.fixture.js'); const engine = await import('../cork/src/index.js'); const { createCorkHost } = await import('./src/layers/cpu/internal/cork-host.js');
for (const hot of [128, 512]) for (const size of [1455616, 1.8 * 2 ** 20 | 0, 2.2 * 2 ** 20 | 0, 2921472, 3.5 * 2 ** 20 | 0, 4 << 20]) {
  const run = await createMemory({ memory: { hot: hot << 20, cacheFloor: hot >= 256 ? 4 << 20 : 2 << 20 } });
  const home = await openRunCache({ memory: run.arena, pages: run.pages, store: fakeOpfs({ quota: 4 * 2 ** 30 }).root, sweepMs: Infinity }); await run.givesRoom?.(home.pageFile);
  const h = createCorkHost({ memoryBudget: testAccount(), engine, run, pageFile: home.pageFile, memorySize: hot << 20, space: 2 ** 31, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000, cork: { hashSlots: 1 << 12 } });
  const code = 0x20000; h.back(code, code + 0x10000); h.writePhysical(code, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
  let to = 0x10000000; const end = to + (hot + 12) * 0x100000; for (; to < end; to += 0x100000) { if (!h.back(to, to + 0x100000)) break; for (let p = to; p < to + 0x100000; p += 0x10000) h.writePhysical(p, Uint8Array.of(9)); }
  const said = []; h.onTrap(()=>{ for (let n = 0; n < 8; n++) { const t = performance.now(); let r; try { home.reader.hold(`x/${n}`, size, { urgent: true }); r = 'ok'; } catch (e){ r = `NO(${e.reason})`; if (!said.some(s=>s.startsWith('WHY'))) said.push('WHY ' + e.message.slice(-420)); } said.push(`${r} ${Math.round(performance.now() - t)}`); } });
  h.writeReg32('eip', code); h.runSlice(100); const f = run.pages.figures(); console.log(`${hot} MB, ${(size / 2 ** 20).toFixed(1)} MB (${Math.ceil(size / 65536) + 1} pages): ${said.join(' | ')}`); run.close(); }
process.exit();
