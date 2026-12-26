/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { differencesOf } from './plain-draws.mjs';

const BENCH = fileURLToPath(new URL('../bench/d3d9-ring-draws.mjs', import.meta.url));

for (const stream of ['shader', 'states', 'still'])
{
    test(`the floor asks the device for what the engine does: ${stream}`, ()=>{
        const { stdout, stderr, status } = spawnSync(process.execPath, [BENCH, '--draws', '300',
            '--frames', '5', '--warm', '3', '--stream', stream, '--floor'], { encoding: 'utf8' });
        assert.equal(status, 0, stdout + stderr);
        const [, calls] = /the floor: .* (\d+) calls, 0 otherwise/.exec(stdout) ?? [];
        assert.ok(Number(calls) > 600, `a vertex group and a draw at the least each: ${stdout}`);
    });
}

test('a call left out, another object, another place or another uniform is a difference', ()=>{
    const [one, two, ring] = ['one', 'two', 'ring'].map(id=>({ id }));
    const uniforms = Int32Array.from({ length: 64 }, (_, k)=>k);
    const engine = [
        { op: 'setPipeline', pipeline: one },
        { op: 'setBindGroup', index: 0, group: two, offsets: [256], resolved: [{ buffer: ring }] },
        { op: 'setVertexBuffer', buffer: one, offset: 0, slot: 0 },
        { op: 'drawIndexed', args: [3, 1, 0, 0] },
        { op: 'setPipeline', pipeline: two },
        { op: 'drawIndexed', args: [6, 1, 0, 0] },
        { op: 'writeBuffer', buffer: ring, bufferOffset: 256, size: 256,
            bytes: new Uint8Array(uniforms.slice().buffer) },
    ];
    const asked = ()=>[['setPipeline', 1], ['setBindGroup', 0, 1, 0], ['setVertexBuffer', 1, 0, 0],
        ['drawIndexed', [3, 1, 0, 0]], ['setPipeline', 2], ['drawIndexed', [6, 1, 0, 0]]];
    const otherwise = (/** @type {(calls: any[][]) => void} */ change, words = uniforms)=>{
        const calls = asked();
        change(calls);
        return differencesOf(calls, words, engine).differences.length;
    };
    assert.equal(otherwise(()=>{}), 0);
    assert.equal(otherwise(calls=>calls.pop()), 1);
    assert.equal(otherwise(calls=>{
        calls[4][1] = 1;
    }), 1, 'one pipeline for the engine\'s two');
    assert.equal(otherwise(calls=>{
        calls[2][2] = 16;
    }), 1);
    assert.equal(otherwise(calls=>{
        calls[3][1][0] = 4;
    }), 1);
    assert.equal(otherwise(()=>{}, uniforms.map((word, k)=>(k === 19 ? 0 : word))), 1);
});
