/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * user32's rectangles in the guest (`inguest-rects.js`) against the host's handlers
 * (`win32.userWords: false`), at both widths: seeded rectangles, empty ones, ones turned over and
 * at a LONG's ends, each answer and each dword of what is written folded into the exit code; one
 * rectangle given as more than one argument; and pointers bad in each way one can be.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as sources from './inguest-rects.js';
import { FRAME, at, held, random, run as runProgram, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

/** Each by what it takes: rectangles, then numbers. */
const CALLS = /** @type {const} */ ([['SetRect', 1, 4], ['SetRectEmpty', 1, 0], ['CopyRect', 2, 0],
    ['EqualRect', 2, 0], ['OffsetRect', 1, 2], ['InflateRect', 1, 2], ['PtInRect', 1, 2],
    ['IsRectEmpty', 1, 0], ['IntersectRect', 3, 0], ['UnionRect', 3, 0]]);
const NAMES = CALLS.map(([name])=>name);
const CROSSED = new RegExp(`!(${NAMES.join('|')})$`);
const IN_HOST = { win32: { userWords: false } };
const SIDES = [0, 1, -1, 5, 10, 11, 100, -100, 0x7fffffff, -0x80000000, 0x7ffffff0];
const PLACES = ['one', 'other', 'third', FRAME];
const DWORDS = [0, 4, 8, 12];

/** The calls of a program. @param {32 | 64} bits
 * @param {(w: import('../../../../../../tools/fixtures/width-program.mjs').Writer) => void} body */
const program = (bits, body)=>widthProgram(bits, {
    imports: { 'USER32.dll': [...NAMES], 'KERNEL32.dll': ['VirtualAlloc', 'VirtualProtect',
        'SetLastError', 'GetLastError', 'ExitProcess'] },
    data: { one: 16, other: 16, third: 16, page: 8, old: 8 }, room: 0x40000,
}, body);

/** Two numbers of a POINT as the width passes them: two slots, or the two halves of one.
 * @param {32 | 64} bits @param {number} x @param {number} y @returns {any[]} */
const pointOf = (bits, x, y)=>(bits === 32 ? [x, y] : [held('point')]);

/** @param {number} seed @param {32 | 64} bits */
const rectangles = (seed, bits)=>{
    const pick = random(seed);
    const side = ()=>SIDES[pick(SIDES.length)];
    return widthProgram(bits, {
        imports: { 'USER32.dll': [...NAMES], 'KERNEL32.dll': ['ExitProcess'] },
        data: { one: 16, other: 16, third: 16, point: 8 }, room: 0x40000,
    }, w=>{
        for (let i = 0; i < 250; i++)
        {
            const [name, rects, numbers] = CALLS[pick(CALLS.length)];
            // The same one twice now and then, as a program intersects one into itself.
            const given = Array.from({ length: rects }, ()=>PLACES[pick(PLACES.length)]);
            for (const place of new Set(given))
            {
                pick(3) > 0 && DWORDS.forEach(offset=>w.store(place, offset, side()));
            }
            const values = Array.from({ length: numbers }, side);
            if (name === 'PtInRect')
            {
                // On a side of it, or one off.
                [0, 1].forEach(half=>{ values[half] = [-1, 0, 5, 9, 10, 11][pick(6)]; });
                DWORDS.forEach(offset=>w.store(given[0], offset, offset < 8 ? 0 : 10));
                values.forEach((value, half)=>w.store('point', half * 4, value));
            }
            w.call(name, [...given.map(at),
                ...name === 'PtInRect' ? pointOf(bits, values[0], values[1]) : values]);
            w.fold();
            new Set(given).forEach(place=>DWORDS.forEach(offset=>w.foldWord(place, offset)));
        }
        w.exit();
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded rectangles come to the same in the guest and in the host at ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            const codes = new Set();
            for (const seed of [1, 2, 3, 4])
            {
                const executable = rectangles(seed, bits);
                const inGuest = await runProgram(executable, CROSSED);
                const inHost = await runProgram(executable, CROSSED, IN_HOST);
                assert.equal(inGuest.code, inHost.code, `seed ${seed}`);
                assert.ok(inHost.calls === 250 && inGuest.calls < 10,
                    `seed ${seed}: ${inGuest.calls} crossed, ${inHost.calls} in the host`);
                codes.add(inGuest.code);
            }
            assert.equal(codes.size, 4);
        });
}

/** A pointer bad in each way one can be, into two pages of which the first is there. */
const POINTERS = {
    'null': { value: 0 }, 'the first page': { value: 0x10 }, 'the last bytes': { value: -8 },
    'half a page past what is committed': { page: 0xff8 }, 'a page not committed': { page: 0x1000 },
    'a page read-only': { page: 0, protect: 2 },
    'over the edge of a page': { page: 0xff8, both: 1 },
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [what, given] of Object.entries(POINTERS))
    {
        const { value, page = 0, protect, both } = /** @type {any} */ (given);
        test(`a rectangle at ${what} ends alike in the guest and in the host at ${bits} bits`,
            { timeout: 120_000 }, async()=>{
                for (const [name, rects, numbers] of CALLS)
                {
                    for (let bad = 0; bad < rects; bad++)
                    {
                        const executable = program(bits, w=>{
                            w.call('VirtualAlloc', [0, 0x2000, 0x2000, 4]);
                            w.keep('page');
                            w.call('VirtualAlloc', [held('page'), both ? 0x2000 : 0x1000, 0x1000,
                                4]);
                            protect && w.call('VirtualProtect', [held('page'), 0x1000, protect,
                                at('old')]);
                            w.add('page', page);
                            for (const place of ['one', 'other', 'third'])
                            {
                                [1, 2, 30, 40].forEach((side, i)=>w.store(place, i * 4, side));
                            }
                            w.call('SetLastError', [7]);
                            w.call(name, [...Array.from({ length: rects }, (_, i)=>(i !== bad
                                ? at(PLACES[i]) : value ?? held('page'))),
                            ...Array.from({ length: name === 'PtInRect' && bits === 64 ? 1
                                : numbers }, (_, i)=>i + 3)]);
                            w.fold();
                            w.call('GetLastError');
                            w.fold();
                            ['one', 'other', 'third'].forEach(place=>
                                DWORDS.forEach(offset=>w.foldWord(place, offset)));
                            w.exit();
                        });
                        const ends = (/** @type {any} */ options)=>runProgram(executable, CROSSED,
                            options).then(({ code })=>({ code }), e=>({ stopped: e.message }));
                        assert.deepEqual(await ends({}), await ends(IN_HOST), `${name}, its ${
                            bad + 1}. pointer`);
                    }
                }
            });
    }
}

test('a rectangle written over the edge of a page is the host\'s before a dword of it is', ()=>{
    const HOST = 0x0badf00d;
    const reading = ['EqualRect', 'PtInRect', 'IsRectEmpty'];
    const writing = CALLS.filter(([name])=>!reading.includes(name));
    for (const [name, rects, numbers] of writing)
    {
        for (const [out, answered] of /** @type {const} */ ([[0x1fec, true], [0x1ff0, true],
            [0x1ff4, false], [0x1ffc, false], [0x2000, true]]))
        {
            let wrote = 0;
            const read = ()=>1;
            const answer = /** @type {any} */ (sources)[name]({ u32: read, i32: read,
                setU32: ()=>{ wrote++; }, host: ()=>HOST }, out,
            ...new Array(rects - 1 + numbers).fill(0x5000));
            assert.equal(answer !== HOST, answered, `${name} at 0x${out.toString(16)}`);
            assert.equal(wrote, answered ? 4 : 0, name);
        }
    }
});
