/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bulk accesses into a frame one of whose pages is closed: the frame's entry then
 * carries CHECK and CLOSED (Cellar's frame table), whose delta is the entry less its
 * low 16 bits, not less its low two. `rep movs` and `rep stos` taken whole, made in
 * place, going down, an x87 state saved and restored, each run translated and on the
 * interpreter, with the source, the destination or both in such a frame, and every
 * byte of the frames and every register compared. A runtime's in-place table
 * expansion, `memmove` sixteen bytes up a frame whose last page was never committed,
 * left each entry's first dword where it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markFrameClosed } from '@bottlify/cellar';
import { createMachine } from '../machine.js';
import { mmuAt, nullFrameOf } from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';

const CODE = 0x401000;
const STACK = 0xf00000;
/** Two frames of data: the first with its last page closed, the second open. */
const CLOSED = 0x600000;
const OPEN = 0x610000;
const FRAME = 0x10000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip', 'eflags'];

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/**
 * The forms, as the bytes between the pointers set and the loop's step: `count` in
 * ecx through edx (the bulk path) or as an immediate (made in place), `down` with DF
 * set, the pointers then at the run's last element.
 */
const FORMS = [
    { name: 'rep movsb', op: [0xf3, 0xa4], size: 1, count: 40 },
    { name: 'rep movsw', op: [0xf3, 0x66, 0xa5], size: 2, count: 20 },
    { name: 'rep movsd', op: [0xf3, 0xa5], size: 4, count: 4 },
    { name: 'rep movsd of an immediate count', op: [0xf3, 0xa5], size: 4, count: 4,
        immediate: true },
    { name: 'rep movsd going down', op: [0xf3, 0xa5], size: 4, count: 6, down: true },
    { name: 'rep movsb going down', op: [0xf3, 0xa4], size: 1, count: 13, down: true },
    { name: 'rep stosb', op: [0xf3, 0xaa], size: 1, count: 33 },
    { name: 'rep stosd', op: [0xf3, 0xab], size: 4, count: 9 },
    { name: 'rep stosd of an immediate count', op: [0xf3, 0xab], size: 4, count: 9,
        immediate: true },
];

/**
 * A program running a form 30 times, so it is translated: each turn its source
 * 16 bytes on and its destination 48, as a table widened in place is.
 *
 * @param {typeof FORMS[number]} form @param {number} source @param {number} target
 */
function program(form, source, target){
    const code = [0xbb, ...le(0)];                          // mov ebx, 0
    const top = code.length;
    const back = form.down ? (form.count - 1) * form.size : 0;
    code.push(0x8d, 0xb3, ...le(source + back));            // lea esi, [ebx + source]
    code.push(0x8d, 0x3c, 0x5b);                            // lea edi, [ebx + ebx*2]
    code.push(0x81, 0xc7, ...le(target + back));            // add edi, target
    code.push(0xb8, ...le(0x11223344));                     // mov eax, pattern
    if (form.immediate)
    {
        code.push(0xb9, ...le(form.count));                 // mov ecx, count
    }
    else
    {
        code.push(0xba, ...le(form.count), 0x89, 0xd1);     // mov edx, count; mov ecx, edx
    }
    code.push(...form.down ? [0xfd] : [], ...form.op, ...form.down ? [0xfc] : []);
    code.push(0x83, 0xc3, 0x10);                            // add ebx, 16
    code.push(0x81, 0xfb, ...le(30 * 16));                  // cmp ebx, 480
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)));  // jne top
    code.push(0xf4);                                        // hlt
    return code;
}

/**
 * The program run on a machine whose frame at CLOSED has its last page closed, as a
 * host keeps a reservation committed in part: the page closed and the frame's
 * entry told so.
 *
 * @param {number[]} code @param {Record<string, unknown>} config
 */
async function run(code, config){
    const m = createMachine({ config: { hotThreshold: 2, ...config } });
    try
    {
        m.load(CODE, code);
        m.load(CLOSED, Array.from({ length: 2 * FRAME - 0x1000 }, (_, i)=>(i * 131 + 7) & 0xff)
            .map((value, i)=>(i >= FRAME - 0x1000 ? 0 : value)));
        m.load(OPEN, Array.from({ length: FRAME }, (_, i)=>(i * 37 + 1) & 0xff));
        m.runtime.pages.markRange(CLOSED + FRAME - 0x1000, 0x1000, PageFlag.INACCESSIBLE);
        markFrameClosed(new Int32Array(m.memory.buffer, mmuAt(m.layout), 2 ** 16),
            nullFrameOf(m.layout), CLOSED >>> 16, true);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        return {
            stop: stop.reason,
            closed: [...m.read(CLOSED, FRAME - 0x1000)],
            open: [...m.read(OPEN, FRAME)],
            registers: Object.fromEntries(REGISTERS.map(name=>[name, m.reg(name)])),
            translated: stop.translated,
        };
    }
    finally
    {
        m.dispose();
    }
}

const PLACES = [
    { name: 'both in the closed frame', source: CLOSED + 0x100, target: CLOSED + 0x2000 },
    { name: 'into the closed frame', source: OPEN + 0x100, target: CLOSED + 0x2000 },
    { name: 'out of the closed frame', source: CLOSED + 0x100, target: OPEN + 0x2000 },
];

for (const form of FORMS)
{
    test(`${form.name} in a frame with a closed page leaves what the interpreter leaves`,
        async()=>{
            for (const place of PLACES)
            {
                const code = program(form, place.source, place.target);
                const interpreted = await run(code, { translate: false });
                const translated = await run(code, {});
                assert.ok(translated.translated > 0, `${place.name}: translated`);
                assert.deepEqual({ ...translated, translated: 0 }, interpreted, place.name);
            }
        });
}

test('an x87 state saved into and restored from a frame with a closed page is the'
    + ' interpreter\'s', async()=>{
    for (const at of [CLOSED + 0x3000, OPEN + 0x3000])
    {
        // 30 times: fld1; fldpi; fnsave [at + ebx*8]; frstor [at + ebx*8]; fstp; fstp
        const code = [0xbb, ...le(0)];
        const top = code.length;
        code.push(0xd9, 0xe8, 0xd9, 0xeb);
        code.push(0xdd, 0x34, 0xdd, ...le(at));             // fnsave [ebx*8 + at]
        code.push(0xdd, 0x24, 0xdd, ...le(at));             // frstor [ebx*8 + at]
        code.push(0xdd, 0xd8, 0xdd, 0xd8);                  // fstp st0; fstp st0
        code.push(0x83, 0xc3, 0x10, 0x81, 0xfb, ...le(30 * 16));
        code.push(0x0f, 0x85, ...le(top - (code.length + 6)), 0xf4);
        const interpreted = await run(code, { translate: false });
        const translated = await run(code, {});
        assert.ok(translated.translated > 0);
        assert.deepEqual({ ...translated, translated: 0 }, interpreted, at.toString(16));
    }
});
