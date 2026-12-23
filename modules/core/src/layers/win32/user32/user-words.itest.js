/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetCursorPos and ShowCursor in the guest (`inguest.js`, `user-words.js`)
 * against the host's own: the gate of the second path, at both widths.
 *
 * Seeded random programs show and hide the cursor, put it on and off the
 * screen and past what the guest's word holds, confine it, and read it back
 * through GetCursorPos (a null pointer too) and GetCursorInfo. Every answer
 * and every position folds into the exit code, which must be the same with
 * every call in the host (`win32.userWords: false`), as must what the page is
 * told of the cursor, and the guest's crossing fewer. Then the page's pointer
 * moves while a program reads the cursor, and threads on several executors
 * change the count together.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assemble, buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';
import { at, random, run, u32, widthProgram } from './width-program.fixture.js';

const CROSSED = /!(GetCursorPos|ShowCursor)$/;
const OPS = ['count', 'count', 'count', 'count', 'put', 'put', 'read', 'read', 'read', 'null',
    'info', 'clip'];
/** On the screen, off it, at the ends of 16 bits and past them. */
const PLACES = [0, 1, 17, 300, 639, -1, -40, 0x7fff, 0x8000, -0x7fff, -0x8000, -0x8001, 0x12345];
const CLIPS = [null, [10, 10, 200, 100], [-0x9000, -0x9000, 0x9000, 0x9000]];

/** @param {number} seed @param {number} count @param {32 | 64} bits */
function cursorProgram(seed, count, bits){
    const pick = random(seed);
    const infoSize = bits === 64 ? 24 : 20;
    return widthProgram(bits, {
        imports: { 'USER32.dll': ['ShowCursor', 'GetCursorPos', 'SetCursorPos', 'GetCursorInfo',
            'ClipCursor'], 'KERNEL32.dll': ['ExitProcess'] },
        data: { point: 8, info: 24, rect: 16 },
    }, w=>{
        let shows = 0;
        for (let i = 0; i < count; i++)
        {
            const op = OPS[pick(OPS.length)];
            if (op === 'count')
            {
                // Toward zero twice in three: the cursor shows and hides often.
                const show = pick(3) === 0 ? shows >= 0 : shows < 0;
                shows += show ? 1 : -1;
                w.call('ShowCursor', [show ? [1, 5, -1][pick(3)] : 0]);
            }
            else if (op === 'put')
            {
                w.call('SetCursorPos', [PLACES[pick(PLACES.length)],
                    PLACES[pick(PLACES.length)]]);
            }
            else if (op === 'read')
            {
                w.store('point', 0, 0x5a5a5a5a);
                w.store('point', 4, 0x5a5a5a5a);
                w.call('GetCursorPos', [at('point')]);
            }
            else if (op === 'null')
            {
                w.call('GetCursorPos', [0]);
            }
            else if (op === 'info')
            {
                w.store('info', 0, infoSize);
                w.call('GetCursorInfo', [at('info')]);
            }
            else
            {
                const clip = CLIPS[pick(CLIPS.length)];
                clip?.forEach((edge, place)=>w.store('rect', place * 4, edge));
                w.call('ClipCursor', [clip ? at('rect') : 0]);
            }
            w.fold();
            for (const [name, offset] of op === 'read' ? [['point', 0], ['point', 4]]
                : op === 'info' ? [['info', 4], ['info', infoSize - 8], ['info', infoSize - 4]]
                    : [])
            {
                w.foldWord(String(name), Number(offset));
            }
        }
        w.exit();
    });
}

const IN_HOST = { win32: { userWords: false } };

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded cursor programs answer alike in the guest and in the host at ${bits} bits`,
        { timeout: 300_000 }, async()=>{
            for (const seed of [1, 2, 3, 4])
            {
                const executable = cursorProgram(seed, 400, bits);
                const inGuest = await run(executable, CROSSED);
                const inHost = await run(executable, CROSSED, IN_HOST);
                assert.equal(inGuest.code, inHost.code, `seed ${seed}: the answers differ`);
                assert.deepEqual(inGuest.shown, inHost.shown, `seed ${seed}: the page's cursor`);
                assert.ok(inHost.shown.length > 4, `seed ${seed}: shown and hidden`);
                assert.ok(inGuest.calls * 2 < inHost.calls, `seed ${seed}: ${inGuest.calls} calls`
                    + ` crossed with the guest's answers, ${inHost.calls} without`);
            }
        });
}

/** Where the page's pointer ends, which the program waits to read. */
const LAST = 400;

/** Reads the cursor until it is at (LAST, LAST): exits 1, or 2 where x was ever not y. */
const watcher = ()=>buildExe({
    imports: { 'USER32.dll': ['GetCursorPos'], 'KERNEL32.dll': ['ExitProcess'] },
    data: { point: new Array(8).fill(0) },
    codeSize: 0x100,
    code: ({ iat, at: placed })=>assemble(/** @type {any[]} */ ([
        { label: 'again' },
        0x68, ...u32(placed('point')), 0xff, 0x15, ...u32(iat('GetCursorPos')),
        0xa1, ...u32(placed('point')), //                                mov eax, [point]
        0x3b, 0x05, ...u32(placed('point') + 4), //                      cmp eax, [point+4]
        { jump: 'jnz', to: 'torn' },
        0x3d, ...u32(LAST), { jump: 'jnz', to: 'again' },
        0x6a, 0x01, 0xff, 0x15, ...u32(iat('ExitProcess')),
        { label: 'torn' }, 0x6a, 0x02, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ])),
});

test('a program reading the cursor in the guest sees each move of the page\'s pointer whole',
    { timeout: 120_000 }, async()=>{
        for (const cores of [1, 2])
        {
            let sent = 0;
            const { code, calls } = await run(watcher(), CROSSED, { cpu: { cores } }, app=>{
                const moving = setInterval(()=>{
                    const place = sent < 40 ? sent * 7 % LAST : LAST;
                    app.input.send({ kind: 'pointerMove', x: place, y: place });
                    if (++sent > 60)
                    {
                        clearInterval(moving);
                    }
                }, 2);
            });
            assert.equal(code, 1, `${cores} executors: x and y of one move`);
            assert.equal(calls, 0, `${cores} executors: no read crossed`);
        }
    });

const WORKER_AT = 0x200;
const [THREADS, ROUNDS] = [3, 4000];

/** Threads that each hide twice and show three times a round; exits with the count after one more. */
const counters = ()=>buildExe({
    imports: { 'USER32.dll': ['ShowCursor'],
        'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
    codeSize: 0x400,
    data: { threads: new Array(4 * THREADS).fill(0) },
    code: ({ iat, at: placed, code })=>{
        const show = (/** @type {number} */ on)=>[0x6a, on, 0xff, 0x15, ...u32(iat('ShowCursor'))];
        /** @type {number[]} */
        const main = [];
        for (let i = 0; i < THREADS; i++)
        {
            main.push(0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_AT)),
                0x6a, 0x00, 0x6a, 0x00, 0xff, 0x15, ...u32(iat('CreateThread')),
                0xa3, ...u32(placed('threads') + 4 * i));
        }
        for (let i = 0; i < THREADS; i++)
        {
            main.push(0x6a, 0xff, 0xff, 0x35, ...u32(placed('threads') + 4 * i),
                0xff, 0x15, ...u32(iat('WaitForSingleObject')));
        }
        main.push(...show(1), 0x50, 0xff, 0x15, ...u32(iat('ExitProcess')));
        const worker = assemble(/** @type {any[]} */ ([
            0x56, 0xbe, ...u32(ROUNDS), { label: 'round' }, //        push esi; mov esi, ROUNDS
            ...show(0), ...show(0), ...show(1), ...show(1), ...show(1),
            0x4e, { jump: 'jnz', to: 'round' },
            0x5e, 0x31, 0xc0, 0xc2, 0x04, 0x00, //                    pop esi; xor eax, eax; ret 4
        ]));
        return [...main, ...new Array(WORKER_AT - main.length).fill(0x90), ...worker];
    },
});

test('threads on three executors showing and hiding together lose no step of the count',
    { timeout: 120_000 }, async()=>{
        const { code, calls } = await run(counters(), CROSSED, { cpu: { cores: 3 } });
        assert.equal(code, THREADS * ROUNDS + 1);
        assert.ok(calls * 2 < THREADS * ROUNDS * 5, `${calls} of ${THREADS * ROUNDS * 5} crossed`);
    });
