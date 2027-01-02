/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that maps one buffer with DISCARD for every draw, faster than the graphics worker
 * reads: each draw is given what it wrote for it, though no page is held and no copy is made
 * (`layers/graphics/remote/promised.js`). A storage handed out again before it was read would have
 * a draw take the constants of one after it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constantsOf, d3d11FramesProgram } from '../../../tools/fixtures/d3d11-frames-program.mjs';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

const SHAPE = { frames: 12, draws: 300 };
const DRAWN = SHAPE.frames * SHAPE.draws;
const MAPPED = Array.from({ length: DRAWN }, (_, draw)=>constantsOf(draw));

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a buffer mapped for each of ${DRAWN} draws is drawn with as each was written, ${bits}`
        + ' bits', async()=>{
        const ran = await runInGraphicsThread(d3d11FramesProgram({ ...SHAPE, reads: true,
            queries: 0, bits }), MAPPED, DRAWN, { memorySize: 128 << 20,
            cpu: { cores: 1 } }, [], { lag: 30 });
        assert.equal(ran.code, 0, ran.text);
        assert.ok(ran.graphics.worker.waits['Present (held)'].count > 0, 'the worker was behind');
        const late = ran.seen.flatMap((there, draw)=>(there ? [] : [draw]));
        assert.deepEqual(late, [], 'draws whose constants the GPU was not given');
        const { lentReads } = ran.graphics.worker;
        // Those near one another go as one lend, what is between them with it.
        assert.ok(lentReads.promised >= DRAWN * 64, 'all of it was lent by the promise');
        assert.deepEqual(Object.keys(lentReads).sort(), ['promised', 'writes']);
        // The one update a frame is held as ever; nothing of the maps is.
        const { rewritten, waitedBy } = ran.memory.pageHolds;
        assert.equal(rewritten, 0, 'copied at once for having been written over before');
        assert.doesNotMatch(waitedBy, /promised|other/);
        assert.deepEqual(ran.divergences, []);
    });
}
