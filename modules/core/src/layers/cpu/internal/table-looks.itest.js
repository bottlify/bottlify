/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a table looked at once before the loop that reads it (`planAhead`): seeded loops
 * at both widths that take a byte, bound it and read a table by it, off registers no turn
 * writes and ones that some turn moves. The tables lie in the space's run, past the memory it
 * is made of and, at 64 bits, 4 GiB above another one. Translated flat, by the frame table and
 * interpreted, a loop leaves the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le, random } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const CODE = 0x20000;
const BYTES = 0x100000;
const NEAR = 0x200000;
/** In the space and past what its run is made of. */
const PAST = 0x60200000;
/** `NEAR` with a high half. */
const ABOVE = 2 ** 32 + NEAR;
const STACK = [0x700000, 0x720000];
const TURNS = 3000;
const PROGRAMS = 24;

/** @param {(n: number) => number} next  a number below `n` @param {32 | 64} bits */
function loopOf(next, bits){
    const pick = (/** @type {number[][]} */ of)=>of[next(of.length)];
    const wide = bits === 64 ? [0x48] : [];
    /** One table's read: the index made of the byte in cl, the read by it. */
    const read = ()=>{
        const index = pick([
            [0x0f, 0xb6, 0xc1], //                              movzx eax, cl
            [0x31, 0xc0, 0x88, 0xc8], //                        xor eax, eax; mov al, cl
            [0x89, 0xc8, 0x83, 0xe0, 0x3f], //                  mov eax, ecx; and eax, 3Fh
            [0x89, 0xc8, 0xc1, 0xe8, 0x19], //                  mov eax, ecx; shr eax, 25
            // mov eax, edx; and eax, 100h; mov al, cl
            [0x89, 0xd0, 0x25, 0, 1, 0, 0, 0x88, 0xc8],
        ]);
        const scaled = pick([[], [0x8d, 0x04, 0x80], [0xc1, 0xe0, 0x02]]); // lea eax, [eax*5]; shl
        // add edx, [edi or ebx + eax*scale + disp]
        const base = pick([[7], [3]])[0];
        return [...index, ...scaled, 0x03, 0x94, pick([[0], [2], [3]])[0] << 6 | base,
            ...le(pick([[0], [4], [0x40], [-8]])[0])];
    };
    const reads = [read(), ...next(2) === 0 ? [read()] : []].flat();
    const body = [0x8a, 0x0e, //                                mov cl, [esi]
        0x80, 0xf9, pick([[0x5e], [0x80]])[0], 0x74, reads.length, ...reads,
        ...next(5) === 0 ? [...wide, 0x83, 0xc7, 0x04] : [], //  add edi, 4
        ...wide, 0xff, 0xc6]; //                                inc esi
    // dec ebp; jnz L; hlt
    body.push(0xff, 0xcd, 0x0f, 0x85);
    return [...body, ...le(-(body.length + 4)), 0xf4];
}

/** @param {32 | 64} bits @param {object} cork */
async function run(bits, cork){
    const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK[1],
        stack: /** @type {any} */ (STACK), closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', ...cork } });
    const places = bits === 64 ? [NEAR, NEAR, PAST, ABOVE] : [NEAR, NEAR, PAST];
    for (const [from, to] of [[CODE, CODE + FRAME], [BYTES, BYTES + FRAME], STACK,
        ...[...new Set(places)].map(at=>[at, at + FRAME])])
    {
        assert.ok(h.back(from, to));
    }
    h.writePhysical(BYTES, Uint8Array.from({ length: FRAME }, (_, i)=>i * 151 + (i >> 7)));
    [...new Set(places)].forEach((at, k)=>h.writePhysical(at,
        Uint8Array.from({ length: FRAME }, (_, i)=>i * 7 + (i >> 8) + k * 59)));
    const next = random(0x7ab1e + bits);
    const ends = [];
    for (let k = 0; k < PROGRAMS; k++)
    {
        const at = CODE + k * 0x100;
        h.writePhysical(at, Uint8Array.from(loopOf(next, bits)));
        const place = ()=>places[next(places.length)] + 0x1000;
        for (const [name, value] of Object.entries({ eax: 0, ecx: 0x12345600, edx: 0,
            esi: BYTES + k * 8, ebp: TURNS, edi: place(), ebx: place(), esp: STACK[1], eip: at }))
        {
            bits === 64 && name !== 'eip'
                ? h.writeReg64(/** @type {any} */ (name.replace('e', 'r')), BigInt(value))
                : h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        h.runSlice(2000);
        for (let slices = 0; slices < 2000 && !h.halted(); slices++)
        {
            h.cork().noteHot(at, 0);
            await h.cork().translatePending();
            h.runSlice(2000);
        }
        assert.ok(h.halted(), `program ${k} ended`);
        ends.push(['eax', 'edx', 'esi', 'edi'].map(name=>(bits === 32
            ? h.readReg32(/** @type {'eax'} */ (name)) >>> 0
            : h.readReg64(/** @type {any} */ (name.replace('e', 'r'))).toString(16))).join(' '));
    }
    const { retired, exits } = h.corkDiagnostics();
    memory.close();
    return { ends, retired, left: exits.untranslated };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: a loop whose table is looked at before it leaves what it leaves`
        + ' interpreted, wherever the table lies', { timeout: 300_000 }, async()=>{
        const interpreted = await run(bits, { translate: false });
        const table = await run(bits, { flatSpace: false });
        const flat = await run(bits, {});
        assert.deepEqual(table.ends, interpreted.ends, 'by the frame table');
        assert.deepEqual(flat.ends, interpreted.ends, 'flat');
        assert.ok(flat.retired > PROGRAMS * TURNS, `${flat.retired} translated`);
        assert.ok(flat.left > 0, 'none was left for a table past the run');
    });
}
