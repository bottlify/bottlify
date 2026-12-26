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
 * left each entry's first dword where it was. And a window tested once a block, at 32
 * and 64 bits: run translated over the frame's open pages, faulting at its closed one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markFrameClosed } from '@bottlify/cellar';
import { createMachine } from '../machine.js';
import { mmuAt, nullFrameOf } from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';
import { CORPUS, compare } from '../testing/long-machine.js';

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
    const m = await createMachine({ config: { hotThreshold: 2, ...config } });
    try
    {
        m.load(CODE, code);
        m.load(CLOSED, Array.from({ length: 2 * FRAME - 0x1000 }, (_, i)=>(i * 131 + 7) & 0xff)
            .map((value, i)=>(i >= FRAME - 0x1000 ? 0 : value)));
        m.load(OPEN, Array.from({ length: FRAME }, (_, i)=>(i * 37 + 1) & 0xff));
        m.runtime.pages.markRange(CLOSED + FRAME - 0x1000, 0x1000, PageFlag.INACCESSIBLE);
        markFrameClosed(new Int32Array(m.memory.buffer, mmuAt(m.layout), 2 ** 16),
            nullFrameOf(m.layout), CLOSED >>> 16, true);
        m.runtime.framesWritten?.(CLOSED >>> 16, (CLOSED >>> 16) + 1);
        // As a host says of a page its program closed: reads test their pages from now on.
        m.runtime.runHoled?.();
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

/**
 * The bodies of a table walk off eax + edi*4, a window tested once a block: two stores
 * and a load (its pages tested with it), or two loads (where reads go untested, their
 * pages tested with the frame). The same bytes at 32 and 64 bits.
 */
const WINDOWS = [
    { name: 'stores and a load', body: [
        0x89, 0x1c, 0xb8,                                   // mov [eax + edi*4], ebx
        0x89, 0x5c, 0xb8, 0x04,                             // mov [eax + edi*4 + 4], ebx
        0x8b, 0x54, 0xb8, 0x08,                             // mov edx, [eax + edi*4 + 8]
    ], instructions: 3 },
    { name: 'loads', body: [
        0x8b, 0x14, 0xb8,                                   // mov edx, [eax + edi*4]
        0x03, 0x54, 0xb8, 0x04,                             // add edx, [eax + edi*4 + 4]
    ], instructions: 2 },
];

/**
 * A lexer's walk: `turns` times the body, the next index taken from what it read, so
 * the loop is no stream of known stride and its block tests its window on every turn;
 * with no `mask`, the index one up a turn (`inc edi`), to reach a page in order.
 * At 64 bits `mov rax, at`, the rest the same bytes.
 *
 * @param {number[]} body @param {number} at @param {number} turns @param {number} mask
 * @param {boolean} [long]
 */
function walk(body, at, turns, mask, long = false){
    const code = long ? [0x48, 0xb8, ...le(at % 2 ** 32), ...le(Math.floor(at / 2 ** 32))]
        : [0xb8, ...le(at)];
    code.push(0x31, 0xff, 0xb9, ...le(turns));              // xor edi, edi; mov ecx, turns
    const top = code.length;
    code.push(...body);
    if (mask === 0)
    {
        code.push(0xff, 0xc7);                              // inc edi
    }
    else
    {
        code.push(0x8d, 0x7c, 0x17, 0x01);                  // lea edi, [edi + edx + 1]
        code.push(0x81, 0xe7, ...le(mask));                 // and edi, mask
    }
    code.push(0x01, 0xd3, 0xff, 0xc9);                      // add ebx, edx; dec ecx
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)));  // jne top
    return code;
}

/** The status flags, which code after a fault overwrites before it reads them. */
const STATUS = 0x8d5;

for (const window of WINDOWS)
{
    test(`a window of ${window.name} into the open pages of a frame with a closed page runs`
        + ' translated', async()=>{
        // CLOSED alone is the pages' to answer, as for a single access: a window that
        // left on it left at every entry, the loop's every instruction interpreted.
        for (const at of [CLOSED + 0x100, OPEN + 0x100])
        {
            const code = [...walk(window.body, at, 2000, 0x3ff), 0xf4];
            const interpreted = await run(code, { translate: false });
            const translated = await run(code, {});
            assert.deepEqual({ ...translated, translated: 0 }, interpreted, at.toString(16));
            const retired = 3 + 2000 * (window.instructions + 5) + 1;
            assert.ok(translated.translated > retired * 0.9,
                `${at.toString(16)}: ${translated.translated} of ${retired} translated`);
        }
    });

    test(`a window of ${window.name} walking into the closed page faults where the`
        + ' interpreter does', async()=>{
        const code = [...walk(window.body, CLOSED + 0xe000, 0x10000, 0), 0xf4];
        const interpreted = await run(code, { translate: false });
        const translated = await run(code, {});
        assert.equal(interpreted.stop, 'fault');
        assert.ok(translated.translated > 0);
        // What the faulting turn's code overwrites is the translator's to drop, as
        // everywhere outside `precise`.
        for (const one of [translated, interpreted])
        {
            one.registers.eflags &= ~STATUS;
        }
        assert.deepEqual({ ...translated, translated: 0 }, interpreted);
    });
}

/** Where the long machine's areas lie: at their places, and in a space past 4 GiB. */
const PLACINGS = [{}, { space: 2 ** 33 }, { space: 2 ** 33, high: 2 ** 32, codeHigh: 2 ** 32 }];

for (const window of WINDOWS)
{
    test(`long mode's window of ${window.name} into the open pages of a frame with a closed`
        + ' page runs translated, and faults at the closed page where the interpreter does',
    ()=>{
        for (const placing of PLACINGS)
        {
            // The data area's frame has its pages past the area closed (`framesClosed`).
            const data = CORPUS.dataAt + (placing.high ?? 0);
            const options = { budget: 100000, framesClosed: true, ...placing };
            /** @param {number} mask @param {string} text */
            const one = (mask, text)=>({ ...CORPUS.cases[0], text, code: Buffer.from(
                walk(window.body, data + 0x100, 0x4000, mask, true)).toString('hex') });
            const opened = compare([one(0x3ff, 'open')], options);
            assert.deepEqual(opened.failures, [], JSON.stringify(placing));
            assert.equal(opened.exits, 1);
            assert.ok(opened.stats.translated > 9 * opened.stats.interpreted,
                `${JSON.stringify(placing)}: ${JSON.stringify(opened.stats)}`);
            // An index up to 0xfff reaches past the area's 8 KiB into its closed pages.
            const off = compare([one(0xfff, 'off')], options);
            assert.deepEqual(off.failures, [], JSON.stringify(placing));
            assert.equal(off.exits, 0);
        }
    });
}

/**
 * `turns` times: a load and a store at addresses the code fixes, `at` and four on, as
 * a program's globals are read and written. At 64 bits each through a SIB with no base.
 *
 * @param {number} at @param {number} turns @param {boolean} [long]
 */
function globals(at, turns, long = false){
    const code = [0xb9, ...le(turns)];                      // mov ecx, turns
    const top = code.length;
    // mov edx, [at]; add ebx, edx; mov [at + 4], ebx
    code.push(...long ? [0x8b, 0x14, 0x25] : [0x8b, 0x15], ...le(at), 0x01, 0xd3);
    code.push(...long ? [0x89, 0x1c, 0x25] : [0x89, 0x1d], ...le(at + 4));
    code.push(0xff, 0xc9);                                  // dec ecx
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)));  // jne top
    return code;
}

test('globals in the open pages of a frame with a closed page run translated, and one in'
    + ' the closed page faults where the interpreter does', async()=>{
    // A frame the code addresses fixed is tested where its delta is loaded: one that left
    // for a closed page elsewhere in it left every region reading a global there.
    for (const at of [CLOSED + 0x100, OPEN + 0x100])
    {
        const code = [...globals(at, 2000), 0xf4];
        const interpreted = await run(code, { translate: false });
        const translated = await run(code, {});
        assert.deepEqual({ ...translated, translated: 0 }, interpreted, at.toString(16));
        const retired = 1 + 2000 * 5 + 1;
        assert.ok(translated.translated > retired * 0.9,
            `${at.toString(16)}: ${translated.translated} of ${retired} translated`);
    }
    // The same loop, then a global in the closed page read once it has run hot.
    const closing = [...globals(CLOSED + 0x100, 50),
        0x8b, 0x05, ...le(CLOSED + FRAME - 0x800), 0xf4];   // mov eax, [closed]
    const faulted = await run(closing, { translate: false });
    const ran = await run(closing, {});
    assert.equal(faulted.stop, 'fault');
    assert.deepEqual({ ...ran, translated: 0 }, faulted);
});

for (const placing of PLACINGS.slice(0, 2))
{
    test(`long mode's globals in a frame with a closed page run translated (${
        JSON.stringify(placing)})`, ()=>{
        const data = CORPUS.dataAt;
        const open = compare([{ ...CORPUS.cases[0], text: 'globals',
            code: Buffer.from(globals(data + 0x100, 0x4000, true)).toString('hex') }],
        { budget: 100000, framesClosed: true, ...placing });
        assert.deepEqual(open.failures, []);
        assert.equal(open.exits, 1);
        assert.ok(open.stats.translated > 9 * open.stats.interpreted, JSON.stringify(open.stats));
        // A global in the closed page past the area: a fault, as the interpreter's.
        const off = compare([{ ...CORPUS.cases[0], text: 'closed global',
            code: Buffer.from(globals(data + CORPUS.dataSize + 0x100, 0x4000, true))
                .toString('hex') }], { budget: 100000, framesClosed: true, ...placing });
        assert.deepEqual(off.failures, []);
        assert.equal(off.exits, 0);
    });
}

/**
 * A walk of loads over one open page of the frame with a closed page (`closedUnder` keeps
 * that page known open between turns), which at turn `at` goes out to the trap port: the
 * host closes the page the walk is in, as the program's own VirtualProtect would, and the
 * next turn's load must fault where the interpreter's does.
 *
 * @param {Record<string, unknown>} config
 */
async function closedMidWalk(config){
    const port = 0xb077;
    const page = CLOSED + 0x2000;
    // mov eax, page; xor edi, edi; mov ecx, 3000
    const code = [0xb8, ...le(page), 0x31, 0xff, 0xb9, ...le(3000)];
    const top = code.length;
    code.push(0x8b, 0x14, 0xb8, 0x03, 0x54, 0xb8, 0x04);   // mov edx, [eax+edi*4]; add edx, [..+4]
    code.push(0x47, 0x81, 0xe7, ...le(0x3fd));              // inc edi; and edi, 0x3fd
    code.push(0x01, 0xd3);                                  // add ebx, edx
    code.push(0x81, 0xf9, ...le(1000), 0x75, 0x07);         // cmp ecx, 1000; jne +7
    code.push(0x52, 0xba, ...le(port), 0xef, 0x5a);         // push edx; mov edx, port; out; pop edx
    code.push(0x49, 0x0f, 0x85, ...le(top - (code.length + 7)), 0xf4); // dec ecx; jnz top; hlt
    const m = await createMachine({ trapPort: port, config: { hotThreshold: 2, ...config } });
    try
    {
        m.load(CODE, code);
        m.load(CLOSED, Array.from({ length: FRAME - 0x1000 }, (_, i)=>(i * 131 + 7) & 0xff));
        m.runtime.pages.markRange(CLOSED + FRAME - 0x1000, 0x1000, PageFlag.INACCESSIBLE);
        markFrameClosed(new Int32Array(m.memory.buffer, mmuAt(m.layout), 2 ** 16),
            nullFrameOf(m.layout), CLOSED >>> 16, true);
        m.runtime.framesWritten?.(CLOSED >>> 16, (CLOSED >>> 16) + 1);
        // As a host says of a page its program closed: reads test their pages from now on.
        m.runtime.runHoled?.();
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const first = await m.run({ maxInstructions: 1_000_000 });
        assert.equal(first.reason, 'trap');
        m.runtime.pages.markRange(page, 0x1000, PageFlag.INACCESSIBLE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        return {
            stop: stop.reason,
            registers: Object.fromEntries(REGISTERS.map(name=>[name,
                name === 'eflags' ? m.reg(name) & ~STATUS : m.reg(name)])),
            translated: first.translated,
        };
    }
    finally
    {
        m.dispose();
    }
}

test('a page closed while a window\'s loop is in it faults the next turn where the interpreter'
    + ' does', async()=>{
    const interpreted = await closedMidWalk({ translate: false });
    const translated = await closedMidWalk({});
    assert.equal(interpreted.stop, 'fault');
    assert.ok(translated.translated > 2000 * 9 * 0.9, `${translated.translated} translated`);
    assert.deepEqual({ ...translated, translated: 0 }, { ...interpreted, translated: 0 });
});
