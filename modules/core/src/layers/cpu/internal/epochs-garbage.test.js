/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The executors' epochs are asked at every unmap of a buffer the program writes. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';
import { epochsOf } from '../module.js';

// What the code makes before V8's last two compilers take part of it away.
setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev');

const CALLS = 10_000;

test('the executors\' epochs lie by their numbers, one gone as one never there', ()=>{
    const counts = /** @type {number[]} */ ([]);
    const [one, three] = [{ index: 1, epoch: ()=>7 }, { index: 3, epoch: ()=>8 }];
    epochsOf([one, three], counts);
    assert.deepEqual([counts[0] ?? 0, counts[1], counts[2] ?? 0, counts[3]], [0, 7, 0, 8]);
    assert.deepEqual([...epochsOf([three], counts)], [0, 0, 0, 8]);
    assert.deepEqual([...epochsOf([{ index: 1 }], counts)], [0, 0, 0, 0]);
});

test('asking them makes nothing', async()=>{
    const remotes = [{ index: 1, epoch: ()=>7 }, { index: 2, epoch: ()=>8 }];
    const counts = /** @type {number[]} */ ([]);
    const work = ()=>{
        for (let call = 0; call < CALLS; call++)
        {
            epochsOf(remotes, counts);
        }
    };
    work();
    const bytes = await settledBytes(work, CALLS) / CALLS;
    assert.ok(bytes <= 2, `${bytes.toFixed(1)} bytes a call`);
});
