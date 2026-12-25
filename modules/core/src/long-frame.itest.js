/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 9 program that never presents, in a bottle its texels would fill: a texture of 4 MB
 * filled, carried over by UpdateTexture and drawn, 24 times (`graphics-wait-program.mjs`). What
 * waits for the frame's end is bounded (`internal/recorded.js`), and what an update carried is
 * taken up as the graphics worker plays it (`takeUp`): read at the draw, a round had the next's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { RECORDING_BYTES } from './layers/graphics/internal/recorded.js';
import { HANDED, graphicsWaitProgram }
    from '../../../tools/fixtures/graphics-wait-program.mjs';

const ROUNDS = 24;
/** The most rounds one recording holds: its fill, and the one that passed it. */
const OPEN = RECORDING_BYTES / HANDED + 1;

test('a program that never presents loses no round of its texels in a bottle of 256 MB',
    { timeout: 120_000 }, async()=>{
        // A round's texels are its number, counted down, X8 sampled as opaque.
        const look = Array.from({ length: ROUNDS }, (_, at)=>new Uint8Array(
            new Uint32Array(8).fill((ROUNDS - at | 0xff000000) >>> 0).buffer));
        const { code, divergences, seen } = await runInGraphicsThread(
            graphicsWaitProgram({ by: 'updates', rounds: ROUNDS }), look, 0,
            { memorySize: 256 << 20 });
        assert.equal(code, 0);
        // The texels' cache may count one body over as the run ends, which is no texel lost.
        assert.deepEqual(divergences.filter(said=>!/^texels\/.* 1 bodies .* past the/.test(said)), []);
        const missing = seen.map((had, at)=>(had ? 0 : at + 1)).filter(Boolean);
        // The rounds of the frame still open as the program ends are nobody's to see.
        assert.ok(missing.length <= OPEN, `rounds not given: ${missing}`);
        assert.ok(missing.every(round=>round > ROUNDS - OPEN), `rounds not given: ${missing}`);
    });
