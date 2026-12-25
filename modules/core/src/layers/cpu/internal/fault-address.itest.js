/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The address a page fault names is the lowest byte of the access that is not there: a program
 * reads it in ExceptionInformation[1] and commits that page; and a store that faults has written
 * nothing, on the page that is there either. Every width, loaded, stored and
 * read-modify-written, inside a page and across two, the first page closed, the second and both,
 * interpreted and translated, at both widths, with one memory and in a space.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { createRunAccount } from '../../cache/account.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';

const MEMORY = 16 << 20;
const ENTRY_VECTOR = 0x7000;
const CODE = 0x11000;
/** The address each turn takes: ordinary memory, and the closed one on the last. */
const TABLE = 0x20000;
const SAFE = 0x30000;
const PAGE = 0x1000;
const TURNS = 200;
/** Where the second page begins: inside a frame, and at one's start. */
const SEAMS = [0x45000, 0x50000];

/** What both pages hold until a store of the program's reaches them. */
const HELD = 0x5a;
const isHeld = (/** @type {number} */ byte)=>byte === HELD;

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];

/**
 * An instruction on [esi], how many bytes it reaches, what leaves the x87 stack as it was;
 * `left` for one that long mode leaves to the interpreter (`emit/long-ops.js`), or both widths do;
 * `step` for one whose address must be aligned to it.
 *
 * @type {[string, number, number[], { long?: boolean, left?: boolean | 'both', step?: number,
 *     before?: number[], after?: number[] }?][]}
 */
const ACCESSES = [
    ['mov al, m', 1, [0x8a, 0x06]], ['mov ax, m', 2, [0x66, 0x8b, 0x06]],
    ['mov eax, m', 4, [0x8b, 0x06]], ['mov rax, m', 8, [0x48, 0x8b, 0x06], { long: true }],
    ['movss x, m', 4, [0xf3, 0x0f, 0x10, 0x06]], ['movsd x, m', 8, [0xf2, 0x0f, 0x10, 0x06]],
    ['movq x, m', 8, [0xf3, 0x0f, 0x7e, 0x06]], ['movups x, m', 16, [0x0f, 0x10, 0x06]],
    ['movhps x, m', 8, [0x0f, 0x16, 0x06]],
    ['movq mm, m', 8, [0x0f, 0x6f, 0x06], { after: [0x0f, 0x77] }],
    ['fld m32', 4, [0xd9, 0x06], { after: [0xdd, 0xd8] }],
    ['fld m64', 8, [0xdd, 0x06], { after: [0xdd, 0xd8] }],
    ['fld m80', 10, [0xdb, 0x2e], { after: [0xdd, 0xd8] }],
    ['fild m64', 8, [0xdf, 0x2e], { after: [0xdd, 0xd8] }],
    ['mov m, al', 1, [0x88, 0x06]], ['mov m, ax', 2, [0x66, 0x89, 0x06]],
    ['mov m, eax', 4, [0x89, 0x06]], ['mov m, rax', 8, [0x48, 0x89, 0x06], { long: true }],
    ['movsd m, x', 8, [0xf2, 0x0f, 0x11, 0x06]], ['movups m, x', 16, [0x0f, 0x11, 0x06]],
    ['fstp m64', 8, [0xdd, 0x1e], { before: [0xd9, 0xe8] }],
    ['fstp m80', 10, [0xdb, 0x3e], { before: [0xd9, 0xe8] }],
    ['fistp m64', 8, [0xdf, 0x3e], { before: [0xd9, 0xe8] }],
    ['fisttp m64', 8, [0xdd, 0x0e], { before: [0xd9, 0xe8] }],
    ['fbstp m80', 10, [0xdf, 0x36], { before: [0xd9, 0xe8], left: true }],
    ['fnstenv m', 28, [0xd9, 0x36], { left: true }],
    ['fnsave m', 108, [0xdd, 0x36], { left: true }],
    ['fxsave m', 512, [0x0f, 0xae, 0x06], { left: 'both', step: 16 }],
    ['movq m, mm', 8, [0x0f, 0x7f, 0x06], { after: [0x0f, 0x77] }],
    ['movhps m, x', 8, [0x0f, 0x17, 0x06]],
    // [edi], where the loop counts: the address and the count change places round it.
    ['maskmovdqu', 16, [0x66, 0x0f, 0xf7, 0xc9], { before: [0x66, 0x0f, 0x76, 0xc9, 0x87, 0xfe],
        after: [0x87, 0xfe], left: true }],
    ['maskmovq', 8, [0x0f, 0xf7, 0xc9], { before: [0x0f, 0x76, 0xc9, 0x87, 0xfe],
        after: [0x87, 0xfe, 0x0f, 0x77], left: true }],
    ['add m, al', 1, [0x00, 0x06]], ['add m, ax', 2, [0x66, 0x01, 0x06]],
    ['add m, eax', 4, [0x01, 0x06]], ['add m, rax', 8, [0x48, 0x01, 0x06], { long: true }],
    ['lock add m, eax', 4, [0xf0, 0x01, 0x06]],
    ['lock add m, rax', 8, [0xf0, 0x48, 0x01, 0x06], { long: true }],
    ['xchg m, rax', 8, [0x48, 0x87, 0x06], { long: true }],
    ['cmpxchg8b m', 8, [0x0f, 0xc7, 0x0e]], ['lock cmpxchg8b m', 8, [0xf0, 0x0f, 0xc7, 0x0e]],
];

/**
 * The loop's code, the same bytes at 32 and 64 bits, and where the access lies in it.
 *
 * @param {number[]} access @param {{ before?: number[], after?: number[] }} round
 */
function codeOf(access, { before = [], after = [] }){
    const code = [0xbf, ...le(TURNS)];                      // mov edi, turns
    const top = code.length;
    code.push(0x8b, 0x34, 0xbd, ...le(TABLE));              // mov esi, [edi*4 + TABLE]
    code.push(...before);
    const at = CODE + code.length;
    code.push(...access, ...after, 0xff, 0xcf);             // the access; dec edi
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)), 0xf4); // jne top; hlt
    return { code, at };
}

/** @param {32 | 64} bits @param {boolean} spaced @param {Record<string, unknown>} cork */
async function machine(bits, spaced, cork){
    const memory = spaced ? await createMemory({ memory: { hot: 2 ** 28 } }) : null;
    const h = createCorkHost({ engine, memorySize: MEMORY, trapPort: 0x1234,
        memoryBudget: memory ? createRunAccount(memory) : testAccount(),
        entryVector: ENTRY_VECTOR, initialStack: 0x700000, stack: [0x600000, 0x710000],
        ...bits === 64 ? { bits } : {},
        ...memory ? { space: bits === 64 ? 2 ** 33 : 2 ** 31, run: memory } : {},
        cork: { sliceMs: Infinity, hotThreshold: 2, worker: false, clock: 'virtual', ...cork } });
    if (spaced)
    {
        h.back(0, MEMORY);
    }
    return { h, close: ()=>{
        if (spaced)
        {
            h.unback(0, MEMORY);
        }
        h.release();
        memory?.close();
    } };
}

for (const [bits, spaced] of /** @type {[32 | 64, boolean][]} */ ([[32, false], [32, true],
    [64, false], [64, true]]))
{
    for (const translate of [false, true])
    {
        test(`a fault names the lowest byte that is not there: ${bits} bits, ${
            spaced ? 'in a space' : 'one memory'}, ${translate ? 'translated' : 'interpreted'}`,
        async()=>{
            /** @type {string[]} */
            const wrong = [];
            let least = 1;
            let cases = 0;
            for (const [name, size, access, { long = false, left = false, step = 1,
                ...round } = {}]
                of ACCESSES)
            {
                if (long && bits === 32)
                {
                    continue;
                }
                for (const from of new Set([-size, step - size, -size >> 1, -step, 0]))
                {
                    for (const closed of [[0], [1], [0, 1]])
                    {
                        const seam = SEAMS[cases % 2];
                        const start = seam + from;
                        const missing = Array.from({ length: size }, (_, i)=>start + i)
                            .find(byte=>closed.includes(byte < seam ? 0 : 1));
                        const { h, close } = await machine(bits, spaced, { translate });
                        const { code, at } = codeOf(access, round);
                        h.writePhysical(CODE, Uint8Array.from(code));
                        h.writePhysical(TABLE, Uint8Array.from(Array.from({ length: TURNS + 1 },
                            (_, turn)=>le(turn === 1 ? start : SAFE)).flat()));
                        h.writePhysical(ENTRY_VECTOR, Uint8Array.from(le(CODE)));
                        h.writePhysical(seam - PAGE, new Uint8Array(2 * PAGE).fill(HELD));
                        for (const page of closed)
                        {
                            h.pageAccess(seam + (page - 1) * PAGE, PAGE, false);
                        }
                        for (let slices = 0; slices < 400 && !h.halted() && !h.fault(); slices++)
                        {
                            h.runSlice(100);
                            await h.cork().translatePending();
                        }
                        const fault = h.fault();
                        const { translatedShare } = h.cork().diagnostics();
                        if (left !== 'both' && !(left && bits === 64))
                        {
                            least = Math.min(least, translatedShare);
                        }
                        // An access that reaches no closed page runs, and the loop to its end.
                        const right = missing === undefined ? h.halted() && !fault
                            : fault?.address === missing && fault.vector === 14
                                && h.readReg32('eip') === at
                                && h.readPhysical(seam - PAGE, 2 * PAGE).every(isHeld);
                        if (!right)
                        {
                            wrong.push(`${name} at ${from}, closed ${closed}: ${
                                fault?.address?.toString(16)} for ${missing?.toString(16)}, ${
                                fault?.vector} at ${h.readReg32('eip').toString(16)} for ${
                                at.toString(16)}`);
                        }
                        cases++;
                        close();
                    }
                }
            }
            assert.deepEqual(wrong, []);
            assert.ok(translate ? least > 0.5 : least === 0, `${least} of it translated`);
        });
    }
}
