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
import { fileURLToPath } from 'node:url';
import { garbageOf, garbageSitesOf } from './ring-garbage.fixture.js';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/gl-ring-draws.mjs',
    import.meta.url));

/**
 * The worker's KB a frame of 690 draws by the core in Rust, at most: 16 to 18 now. Counted after
 * twelve frames, once compiling has settled: counted after three, the code tiered later beside
 * other work and the number moved with the load.
 */
const FRAME_KB = 22;

/** The engine's, in the GL calls, which the core answers, watching the program's writes by the
 * processor's write clock as a run does: 17 to 19. */
const ENGINE_KB = 24;

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'runs alone, where nothing else takes the processor: npm run test:realtime';

/** What a site makes a frame at most, KB: each is of a frame's end or of a batch, none of a draw.
 * `glDrawElements` is the calls that no ring carries, out of the program's own arrays; the bench's
 * own marks are left out. */
const SITE_KB = 2;
const OF_CALLS = /^(glDrawElements exports|subarray :0 <- window pointers|mark side-allocations)/;

const SHAPE = ['--runs', '0', '--frames', '60', '--warm', '12', '--dynamic', '--models', '8'];
const SCENE = ['--rust', ...SHAPE];

test('a frame of Doom 3\'s shape leaves under a bound of garbage on the graphics worker and in'
    + ' the engine\'s GL calls', { skip: REALTIME ? false : ALONE }, ()=>{
    const total = garbageOf(BENCH, SCENE);
    assert.ok(total.worker <= FRAME_KB,
        `the worker made ${total.worker} KB a frame, past ${FRAME_KB}`);
    assert.ok(total.engine <= ENGINE_KB,
        `the engine made ${total.engine} KB a frame, past ${ENGINE_KB}`);
    for (const { side, site, kb } of garbageSitesOf(BENCH, SCENE))
    {
        assert.ok(kb <= SITE_KB || OF_CALLS.test(site), `${side} ${site}: ${kb} KB a frame`);
    }
});

test('a frame that fills a buffer between its draws is sent in no more parts than JavaScript\'s',
    { skip: REALTIME ? false : ALONE }, ()=>{
        // 90 submits and as many passes, while the core kept one bit for a buffer that was read.
        const [core, reference] = [SCENE, SHAPE].map(args=>garbageOf(BENCH, args));
        assert.ok((core.submits ?? NaN) <= (reference.submits ?? NaN)
            && (core.passes ?? NaN) <= (reference.passes ?? NaN),
        `${core.submits} submits and ${core.passes} passes a frame, ${reference.submits} and ${
            reference.passes} by JavaScript`);
    });
