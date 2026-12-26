/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many instructions OpenGL's busiest routines run a call, once the call has been made before.
 * Doom 3 makes some twenty thousand of these calls a frame, and every tenth instruction of its
 * thread was one of theirs: a check put into the road all of them take is a cost to be seen here.
 * And that the short road and the long one leave the same record.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from '../../opengl/constants.js';
import { GL_REPEATS } from '../block.js';
import { BLOCK, DATA, glRoutines } from './command-length.fixture.js';

/** @param {number[]} values */
const floats = values=>Array.from(new Uint8Array(Float32Array.from(values).buffer));

/** By call: its arguments the k-th time, and the most instructions one takes.
 * @type {Record<string, [(k: number) => number[], number]>} */
const CALLS = {
    glProgramEnvParameter4fvARB: [()=>[GL.VERTEX_PROGRAM_ARB, 5, DATA], 49],
    glVertexAttribPointerARB: [k=>[8, 2, GL.FLOAT, 0, 60, 56 + k * 64], 55],
    glDrawElements: [k=>[GL.TRIANGLES, 300 + 3 * k, GL.UNSIGNED_SHORT, DATA], 113],
    glActiveTextureARB: [k=>[GL.TEXTURE0 + (k & 3)], 24],
    glBindTexture: [k=>[GL.TEXTURE_2D, 10 + (k & 7)], 42],
    glVertexPointer: [k=>[3, GL.FLOAT, 60, k * 64], 41],
    glColorPointer: [k=>[4, GL.UNSIGNED_BYTE, 60, 12 + k * 64], 41],
    glBindBufferARB: [k=>[GL.ARRAY_BUFFER, 1 + (k & 7)], 44],
    glDepthMask: [k=>[k & 1], 22],
};

for (const [name, [argsOf, most]] of Object.entries(CALLS))
{
    test(`${name} takes at most ${most} instructions a call made before`, ()=>{
        const { machine, call } = glRoutines();
        for (let k = 0; k < 24; k++)
        {
            machine.write(DATA, floats([k + 1, 2, 3, 4]));
            const { instructions, left, record } = call(name, ...argsOf(k));
            assert.equal(left, false, 'the routine takes it');
            assert.ok(record.length > 0, 'and makes a record');
            assert.ok(k < 16 || instructions <= most, `${instructions} instructions`);
        }
    });
}

test('a parameter written again as it was makes no record, and one that moved the record any'
    + ' first write makes', ()=>{
    for (const target of [GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB])
    {
        for (const [name, argsOf] of /** @type {[string, (v: number[]) => number[]][]} */ ([
            ['glProgramEnvParameter4fvARB', ()=>[target, 7, DATA]],
            ['glProgramLocalParameter4fvARB', ()=>[target, 7, DATA]],
            ['glProgramEnvParameter4fARB', words=>[target, 7, ...words]],
            ['glProgramLocalParameter4fARB', words=>[target, 7, ...words]],
        ]))
        {
            const { machine, call } = glRoutines();
            /** @param {number[]} values */
            const write = values=>{
                machine.write(DATA, floats(values));
                return call(name, ...argsOf([...new Uint32Array(
                    Float32Array.from(values).buffer)]));
            };
            /** A record without what places it: the address its pointer has been given. */
            const plain = (/** @type {number[]} */ record)=>[...record.slice(0, 16),
                ...record.slice(-16)];
            write([1, 2, 3, 4]);
            const again = write([1, 2, 3, 4]);
            assert.deepEqual(again.record, [], `${name}: as it was`);
            // Nine of ten are such in Doom 3; a fragment program's is found by one test more.
            assert.ok(again.instructions <= (/Env/.test(name) ? 33 : 45),
                `${name}: ${again.instructions} instructions`);
            for (const values of [[9, 2, 3, 4], [9, 2, 3, 5], [NaN, 2, 3, 5]])
            {
                const short = write(values);
                assert.ok(short.instructions < 80, `${name}: by the short road`);
                assert.deepEqual(write(values).record, [], `${name}: kept`);
                // Under another stamp nothing kept is known: the long road.
                machine.writeU32(BLOCK + GL_REPEATS.STAMP, 2);
                const long = write(values);
                assert.ok(long.instructions > 80, `${name}: by the long road`);
                assert.deepEqual(plain(short.record), plain(long.record), name);
                machine.writeU32(BLOCK + GL_REPEATS.STAMP, 3);
                write(values);
            }
        }
    }
});
