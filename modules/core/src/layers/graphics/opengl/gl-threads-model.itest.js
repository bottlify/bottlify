/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ring with two threads (`gl-threads-contract.itest.js`), the engine's side of its contexts the
 * core in Rust against JavaScript making every call at once: what it answers, what the ring's block
 * is filled from and taken back into it, and every read of the GPU from what it has recorded
 * (roadmap/opengl-one-core.md). JavaScript draws both, so the other programs of the contract, by
 * lists and arrays its player keeps in its own way, are held in `gl-threads-rust.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cork from '../../../../../cork/src/index.js';

process.env.BOTTLIFY_GL_MODELS = 'engine';
const { generate, standOn } = await import('../../../gl-threads.fixture.js');
const { play } = standOn(cork);

test('two threads draw through the ring, the engine in Rust, as every call made in JavaScript',
    { timeout: 600000 }, async()=>{
        /** @type {string[]} */
        const wrong = [];
        const total = { taken: 0, draws: 0, left: 0, unbound: 0 };
        for (let seed = 0; seed < 80; seed++)
        {
            const shared = seed % 2 === 1;
            const outcome = await play(generate(seed, 300, shared), shared, 'worker');
            wrong.push(...outcome.wrong.slice(0, 3).map(line=>`seed ${seed}: ${line}`));
            total.taken += outcome.taken;
            total.draws += outcome.draws;
            total.left += outcome.left;
            total.unbound += outcome.unbound;
        }
        assert.deepEqual(wrong, []);
        // Not vacuous: runs were played without their binds, which were taken from the block.
        assert.ok(total.draws > 0 && total.unbound > 0 && total.left > total.taken / 100,
            JSON.stringify(total));
    });
