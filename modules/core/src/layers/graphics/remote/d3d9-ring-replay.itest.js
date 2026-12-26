/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics worker's second path against the device that draws itself: seeded Direct3D
 * 9 frames through the command ring (`tools/bench/d3d9-ring-draws.mjs`) and draws of the
 * kinds the renderer takes apart (`--cases`), recorded, shipped and played, ask the GPU
 * what the same frames asked of a device of its own, call for call and byte for byte. A
 * view or a scratch reused on either side before what it held was taken changes what the
 * GPU is given, and fails here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/d3d9-ring-draws.mjs',
    import.meta.url));

/**
 * Each frame's hash of what it asked of the GPU, the first left out: the devices are made
 * then, and a played device numbers its shaders after the recording's, and uploads a
 * dynamic buffer it has never been sent whole.
 * @param {'remote' | 'direct'} mode @param {number} seed @param {...string} how
 */
const framesOf = (mode, seed, ...how)=>{
    const out = execFileSync(process.execPath, [BENCH, '--digest', '--mode', mode, '--seed',
        String(seed), '--draws', '200', '--cases', '60', '--frames', '5', '--warm', '1', ...how],
    { encoding: 'utf8' });
    assert.match(out, /gpu errors 0/, `the GPU refused nothing:\n${out}`);
    return [...out.matchAll(/^frame (\d+) (\w+)$/gm)].filter(match=>match[1] !== '0')
        .map(match=>match[2]);
};

test('vertices and indices a program appends draw by draw, lent joined, are the bytes the device'
    + ' asks the GPU to take', ()=>{
    const played = framesOf('remote', 4, '--stream', 'appended');
    assert.equal(played.length, 4, 'every frame hashed');
    assert.deepEqual(played, framesOf('direct', 4, '--stream', 'appended'));
});

for (const seed of [1, 2, 3])
{
    test(`Direct3D 9 frames played from a recorded ring ask the GPU what the device asked,`
        + ` seed ${seed}`, ()=>{
        const played = framesOf('remote', seed);
        assert.equal(played.length, 4, 'every frame hashed');
        assert.deepEqual(played, framesOf('direct', seed));
    });
}

for (const seed of [1, 2, 3])
{
    test('and so they do where every frame of the program no call lent was put out to the disk'
        + ` before the graphics worker played it, seed ${seed}`, ()=>{
        const played = framesOf('remote', seed, '--put-out');
        assert.equal(played.length, 4, 'every frame hashed');
        assert.deepEqual(played, framesOf('direct', seed));
    });
}
