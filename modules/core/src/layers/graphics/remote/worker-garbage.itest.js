/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a graphics worker leaves for the collector a frame of Doom 3's shape, measured by
 * `tools/bench/gl-ring-draws.mjs` (V8's sampling heap profiler, garbage included, the fake
 * GPU's own left out): a phone's browser cannot afford a worker that makes a frame's worth
 * of objects to throw away. The bound is above what the tree makes now, below what it made
 * when every built uniform block walked an iterator and every layout change made a record.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/gl-ring-draws.mjs',
    import.meta.url));

/**
 * The worker's bytes a frame of 690 draws, at most: 51 to 53 KB (the tree made 137 to 144,
 * then 85 to 87, then 62 to 68 with an argument list a call record, then 60 to 64 with
 * three views and the pieces a ring run, then 55 to 59 with views of each batch and each page
 * read). Counted after twelve frames, once compiling has settled: counted after three, the code tiered later beside
 * other work and the number moved with the load.
 */
const FRAME_KB = 58;

/**
 * The engine's, in the GL calls, watching the program's writes by the processor's write
 * clock as a run does: 21 to 23 KB over 48 frames (24 to 28 with an argument list a call;
 * 38 to 39 while the engine's write watch emptied its list of pages at every clean look; 42 to 44 with a stand-in for the ring's
 * service and a span for each kept range made every time).
 */
const ENGINE_KB = 26;

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'runs alone, where nothing else takes the processor: npm run test:realtime';

/**
 * Sites a draw once allocated at, and the most each makes a frame now: `uniformsOf` made
 * 12 KB and its iterator 8, `slotsOf`, `allBuffers`, `clearWith`, `noteWritten` 4 to 6 each,
 * `lentWhole` 3, `setBindings` 5, the wire's `record` 2 and its ring run's views 3; on the
 * engine's side the twin's `drawArrays` 4 and its iterator 4, `clientReads` 9, `indexBounds`
 * 6, `claimWritten`'s iterator 2, `serviceOf` 4 and the kept range's span 2. One sample
 * alone reads as 1 KB, so a site that makes nothing is held under 2.
 * @type {Record<'worker' | 'engine', [RegExp, number][]>}
 */
const CUT = {
    worker: [[/^uniformsOf /, 6], [/^next :0 <- uniformsOf /, 2],
        [/^next :0 <- allBuffers /, 2], [/^slotsOf /, 2], [/^clearWith /, 2],
        [/^noteWritten /, 2], [/^keepUnits /, 2], [/^lentWhole /, 2], [/^setBindings /, 2],
        [/^colourAttachmentsOf /, 2], [/^record wire/, 2], [/ <- pieces wire/, 2]],
    engine: [[/^drawArrays gpu-model/, 2], [/^next :0 <- drawArrays gpu-model/, 2],
        [/^clientReads /, 2], [/^indexBounds /, 2], [/^next :0 <- claimWritten /, 2],
        [/^serviceOf /, 2], [/^\(anonymous\) kept-ranges/, 2]],
};

test('a frame of Doom 3\'s shape leaves under a bound of garbage on the graphics worker and in'
    + ' the engine\'s GL calls', { skip: REALTIME ? false : ALONE }, ()=>{
    const out = execFileSync(process.execPath, [BENCH, '--runs', '0', '--frames', '60',
        '--warm', '12', '--sites', '400', '--dynamic', '--models', '8'],
    { encoding: 'utf8' });
    const total = /allocated a frame, sampled: engine (\d+) KB, worker (\d+) KB/.exec(out);
    assert.ok(total, `the bench said what each side allocated:\n${out.slice(-2000)}`);
    assert.ok(Number(total[2]) <= FRAME_KB,
        `the worker made ${total[2]} KB a frame, past ${FRAME_KB}`);
    assert.ok(Number(total[1]) <= ENGINE_KB,
        `the engine made ${total[1]} KB a frame, past ${ENGINE_KB}`);
    for (const side of /** @type {const} */ (['worker', 'engine']))
    {
        const sites = [...out.matchAll(new RegExp(`^ {2}${side} +(\\d+) KB {2}(.+)$`, 'gm'))]
            .map(match=>/** @type {[string, number]} */ ([match[2], Number(match[1])]));
        assert.ok(sites.length > 0, `the bench listed the ${side}'s sites`);
        for (const [site, kb] of sites)
        {
            const most = CUT[side].find(([pattern])=>pattern.test(site))?.[1] ?? Infinity;
            assert.ok(kb < most, `${side} ${site}: ${kb} KB a frame, ${most} at most`);
        }
    }
});
