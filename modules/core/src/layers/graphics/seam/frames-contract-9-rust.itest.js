/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Rust Direct3D 9 against the JavaScript one, as a gate: seeded programs that stream vertices
 * and indices through dynamic buffers (`streaming`) - DISCARD, NOOVERWRITE and neither, wraps,
 * appends between draws, fans and strips, vertices of the program's own memory - recorded and
 * played on each. What the program is answered and what each draw reads is the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D9 } from './guest-machine.itest.js';
import { play, streaming } from './frames-contract.itest.js';
import { LATE_INDICES, bytesDrawn, rustTwin } from '../d3d9-core/live/twin.fixture.js';

test('Direct3D 9 in Rust: each draw reads what it reads of the JavaScript device, whatever a frame'
    + ' streamed through its dynamic buffers', { timeout: 300_000 }, async()=>{
    let late = 0;
    let drawn = 0;
    for (let seed = 1; seed <= 40; seed++)
    {
        const steps = streaming(seed, 120, true);
        const js = await play(D3D9, true, steps, true);
        const rust = await play(D3D9, true, steps, true, 32, false, rustTwin, ()=>{
            late++;
        });
        assert.deepEqual(rust.answers, js.answers, `seed ${seed}`);
        const [read, expected] = bytesDrawn(rust.gpu, js.gpu);
        assert.deepEqual(read, expected, `seed ${seed}`);
        drawn += expected.length;
    }
    assert.ok(drawn > 1000, `${drawn} draws compared`);
    assert.ok(late > 0, LATE_INDICES);
});
