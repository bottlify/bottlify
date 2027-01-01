/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that draws triangles out of one array of its own memory, written anew before each:
 * glDrawArrays' routine, or glDrawElements' with indices written anew too, copies them into the
 * command ring, so each triangle reaches the
 * GPU as it was at its call, by either renderer of the graphics worker, and no draw is the host's
 * to lend memory for. Without the copy the worker would find what was written last.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { call, floatBits, importsWith, setupCode, setupData, u32 }
    from '../../../tools/fixtures/gl-program.mjs';

const GL_TRIANGLES = 4;
const GL_UNSIGNED_SHORT = 0x1403;
const GL_FLOAT = 0x1406;
const GL_VERTEX_ARRAY = 0x8074;
const DRAWS = 12;
/** The first corner of each triangle, and what is written there once all are drawn. */
const CORNERS = Array.from({ length: DRAWS }, (unused, k)=>[-0.75 + k / 64, 0.5 + k / 128]);
const AFTER = [0.8125, -0.4375];

/** @param {number[]} values */
const bytesOf = values=>new Uint8Array(Float32Array.from(values).buffer);

/** @param {boolean} indexed */
const program = indexed=>buildExe({
    imports: importsWith({ 'OPENGL32.dll': ['glEnableClientState', 'glVertexPointer',
        'glDrawArrays', 'glDrawElements'], 'GDI32.dll': ['SwapBuffers'] }),
    codeSize: 0x800,
    data: { ...setupData(), corners: [...bytesOf([0, 0, 0.5, -0.5, 0.25, 0.75])],
        order: [0, 0, 0, 0, 0, 0, 0, 0] },
    code: ({ iat, at })=>{
        /** `mov dword [corners + 4k], value` @param {number[]} corner */
        const written = corner=>corner.flatMap((value, k)=>
            [0xc7, 0x05, ...u32(at('corners') + 4 * k), ...u32(floatBits(value))]);
        /** `mov dword [order + 4k], ...`: three shorts. @param {number[]} order */
        const ordered = ([a, b, c])=>[a | b << 16, c].flatMap((value, k)=>
            [0xc7, 0x05, ...u32(at('order') + 4 * k), ...u32(value)]);
        /** @param {number} k */
        const drawn = k=>(indexed ? [...ordered(k % 2 === 0 ? [0, 1, 2] : [2, 0, 1]),
            ...call(iat, 'glDrawElements', [GL_TRIANGLES, 3, GL_UNSIGNED_SHORT, at('order')])]
            : call(iat, 'glDrawArrays', [GL_TRIANGLES, 0, 3]));
        return [
            ...setupCode(iat, at),
            ...call(iat, 'glEnableClientState', [GL_VERTEX_ARRAY]),
            ...call(iat, 'glVertexPointer', [2, GL_FLOAT, 0, at('corners')]),
            ...CORNERS.flatMap((corner, k)=>[...written(corner), ...drawn(k)]),
            ...written(AFTER), ...ordered([0, 0, 0]),
            0xff, 0x35, ...u32(at('hdc')), 0xff, 0x15, ...u32(iat('SwapBuffers')),
            ...call(iat, 'ExitProcess', [0]),
        ];
    },
});

for (const [rust, indexed] of [[false, false], [true, false], [false, true], [true, true]])
{
    test(`each triangle drawn out of one array is the one at its call, ${indexed ? 'indexed, '
        : ''}${rust ? 'in Rust' : 'in JavaScript'}`, { timeout: 120000 }, async()=>{
        const { code, divergences, seen, given, graphics } = await runInGraphicsThread(
            program(indexed), CORNERS.map(bytesOf), 1, { graphics: { rust } }, [bytesOf(AFTER)]);
        assert.equal(code, 0);
        assert.deepEqual(divergences, []);
        assert.deepEqual(seen, CORNERS.map(()=>true), 'each reaches the device');
        assert.deepEqual(given, [false], 'and what was written after them does not');
        assert.equal(graphics.worker.lent.lent, 0, 'no draw was the host\'s');
    });
}
