/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A copy whose destination lies just ahead of its source reads what it has just written,
 * and where one memory has two addresses only the memory says so: a view of a file mapped twice
 * copied from one address to the other. Every element size, both ways, every distance to 64
 * bytes, at both widths, by `rep` with a short count the code sets and a long one, and by a loop
 * of its own, interpreted and translated,
 * against the bytes one element at a time leaves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const CODE = 0x20000;
const HERE = 0x200000;
/** Lies where `HERE` does. */
const THERE = 0x500000;
const STACK = [0x700000, 0x720000];
/** Where in the frame the source begins: in the middle of a page. */
const AT = 0x1800;
/** Bytes a copy moves: one short enough to be made in place, and one that is not. */
const LENGTHS = [48, 1024];

/** `rep movs` by its element's size. @type {Record<number, number[]>} */
const MOVES = { 1: [0xf3, 0xa4], 2: [0x66, 0xf3, 0xa5], 4: [0xf3, 0xa5], 8: [0xf3, 0x48, 0xa5] };

/** @param {number} i */
const seeded = i=>i * 7 + (i >> 5) & 0xff;

/** What the copy leaves about it, one element after another.
 * @param {number} size @param {number} count @param {number} lead @param {boolean} down */
function left(size, count, lead, down){
    const bytes = Uint8Array.from({ length: 0x3000 }, (_, i)=>seeded(i));
    for (let n = 0; n < count; n++)
    {
        const from = AT + (down ? -n : n) * size;
        bytes.copyWithin(from + lead, from, from + size);
    }
    return bytes;
}

/** @param {32 | 64} bits @param {object} cork */
async function hostOf(bits, cork){
    const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK[0] + FRAME,
        stack: /** @type {any} */ (STACK), closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', wasmInterpreterAfter: 0, ...cork } });
    for (const [from, to] of [[CODE, CODE + FRAME], STACK, [HERE, HERE + FRAME],
        [THERE, THERE + FRAME]])
    {
        assert.ok(h.back(from, to));
    }
    const own = h.shareFrames(HERE, FRAME);
    assert.ok(own !== null && h.shareFrames(THERE, FRAME, own) !== null);
    return { h, close: ()=>memory.close() };
}

/**
 * Every copy of a width, the code of each kept from distance to distance.
 *
 * @param {32 | 64} bits @param {object} cork
 */
async function copies(bits, cork){
    const { h, close } = await hostOf(bits, cork);
    const wide = bits === 64 ? [0x48] : [];
    const sizes = [1, 2, 4, 8].filter(size=>size <= bits / 8);
    const kinds = sizes.flatMap(size=>LENGTHS.flatMap(length=>[
        ...[false, true].map(down=>({ size, count: length / size, down, by: 'rep' })),
        { size, count: length / size, down: false, by: 'a loop' },
        ...bits === 64 && size === 1 ? [{ size, count: length, down: false, by: 'an index' }]
            : []]));
    // lea eax, [ebx+length]; L: movs; cmp esi, eax; jne L
    const loop = (/** @type {number} */ size, /** @type {number} */ length)=>{
        const turn = [...MOVES[size].filter(byte=>byte !== 0xf3), ...wide, 0x39, 0xc6, 0x75];
        return [...wide, 0x8d, 0x83, ...le(length), ...turn, -(turn.length + 1) & 0xff];
    };
    // xor ecx, ecx; mov edx, length; L: movzx eax, byte [rsi+rcx]; mov [rdi+rcx], al;
    // add rcx, 1; cmp rcx, rdx; jne L
    const indexed = (/** @type {number} */ length)=>[0x31, 0xc9, 0xba, ...le(length),
        0x0f, 0xb6, 0x04, 0x0e, 0x88, 0x04, 0x0f, 0x48, 0x83, 0xc1, 0x01, 0x48, 0x39, 0xd1,
        0x75, 0xf0];
    for (const [k, { size, count, down, by }] of kinds.entries())
    {
        const at = CODE + k * 0x40;
        // cld or std; mov esi, ebx; mov edi, ebp; then mov ecx, count; rep movs, or a loop; hlt
        h.writePhysical(at, Uint8Array.from([down ? 0xfd : 0xfc, ...wide, 0x89, 0xde, ...wide,
            0x89, 0xef, ...by === 'a loop' ? loop(size, count * size)
                : by === 'an index' ? indexed(count)
                    : [0xb9, ...le(count), ...MOVES[size]], 0xf4]));
        h.cork().noteHot(at, 0);
        await h.cork().translatePending();
        for (let lead = -64; lead <= 64; lead++)
        {
            h.writePhysical(HERE, Uint8Array.from({ length: 0x3000 }, (_, i)=>seeded(i)));
            for (const [name, value] of Object.entries({ ebx: HERE + AT, ebp: THERE + AT + lead,
                eip: at, esp: STACK[0] + FRAME }))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            h.runSlice(1 << 16);
            assert.ok(h.halted());
            assert.deepEqual(h.readPhysical(HERE, 0x3000), left(size, count, lead, down),
                `${size} bytes an element, ${count} of them, by ${by}, ${
                    down ? 'down' : 'up'}, ${lead} on`);
        }
    }
    const { retired } = h.corkDiagnostics();
    close();
    return retired;
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [how, cork] of /** @type {[string, object][]} */ ([
        ['the JavaScript interpreter', { translate: false, wasmInterpreter: false }],
        ['the wasm interpreter', { translate: false }], ['translated code', {}]]))
    {
        test(`${bits} bits, ${how}: a copy between two addresses of one memory reads what it`
            + ' wrote', { timeout: 300_000 }, async()=>{
            const translated = await copies(bits, cork);
            assert.equal(translated > 0, how === 'translated code', `${translated} translated`);
        });
    }
}
