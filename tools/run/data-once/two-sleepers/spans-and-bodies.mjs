/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What leaves the cache for a run of spans, and when the spans give their pages back: a RAM of
 * 32 MB full of bodies, then 160 spans of 100,000 bytes, then none.
 *
 *     CELLAR=<a checkout's src/index.js> node spans-and-bodies.mjs
 */

const { createMemory, createReader } = await import(process.env.CELLAR ?? '@bottlify/cellar');
const MIB = 1 << 20;
const SIZE = 100_000;
const run = await createMemory({ memory: { hot: 32 * MIB, limit: 32 * MIB, reserve: 0 },
    threads: 4 });
const keeper = await run.openKeeper({ disk: null });
await keeper.ready();
const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
const said = (what, spans)=>console.log(`${what.padEnd(28)} bodies ${
    (keeper.figures().hotBytes / MIB).toFixed(1)} MB, free ${run.figures().pages.free
} pages of 64 KB, spans ${spans?.figures().steps ?? 0} steps`);

for (let i = 0; i < 400; i++)
{
    reader.put(`body/${i}`, new Uint8Array(SIZE));
}
said('full of bodies');
const spans = run.spans(MIB, { most: 24 * MIB });
const placed = Array.from({ length: 160 }, ()=>spans.place(SIZE));
said('160 spans placed', spans);
placed.forEach(at=>spans.give(at));
for (let turn = 1; turn < 4; turn++)
{
    await new Promise(resolve=>{ setTimeout(resolve, 3300); });
    said(`given, ${(turn * 3.3).toFixed(1)} s idle`, spans);
    spans.give(spans.place(100));
    said('  and one placed and given', spans);
}
process.exit(0);
