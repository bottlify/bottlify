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
import { createApp } from '../../../app.js';
import { assemble, buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** @param {number} seed */
const random = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return (state >>> 8) % n;
    };
};

const OPS = ['count', 'count', 'count', 'count', 'put', 'put', 'read', 'read', 'read', 'null',
    'info', 'clip'];
/** On the screen, off it, at the ends of 16 bits and past them. */
const PLACES = [0, 1, 17, 300, 639, -1, -40, 0x7fff, 0x8000, -0x7fff, -0x8000, -0x8001, 0x12345];
const CLIPS = [null, [10, 10, 200, 100], [-0x9000, -0x9000, 0x9000, 0x9000]];

/**
 * The program in either width: `call` leaves the answer in EAX, and `fold`
 * mixes it into EDI, which neither convention gives away.
 *
 * @param {number} seed @param {number} count @param {32 | 64} bits
 */
function cursorProgram(seed, count, bits){
    const pick = random(seed);
    const long = bits === 64;
    const infoSize = long ? 24 : 20;
    return buildExe({
        bits,
        imports: { 'USER32.dll': ['ShowCursor', 'GetCursorPos', 'SetCursorPos', 'GetCursorInfo',
            'ClipCursor'], 'KERNEL32.dll': ['ExitProcess'] },
        codeSize: 0x10000,
        data: { point: new Array(8).fill(0), info: new Array(24).fill(0),
            rect: new Array(16).fill(0) },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = [];
            /** An operand by its place: RIP-relative at 64 bits, `after` it the bytes to come. */
            const operand = (/** @type {number[]} */ op, /** @type {number} */ to, after = 0)=>{
                bytes.push(...op);
                bytes.push(...u32(long ? to - (code(bytes.length) + 4 + after) : to));
            };
            /** @param {string} name @param {(number | string)[]} args  a number, or data by name */
            const call = (name, args)=>{
                if (long)
                {
                    args.forEach((arg, place)=>{
                        if (typeof arg === 'string')
                        {
                            operand(place === 0 ? [0x48, 0x8d, 0x0d] : [0x48, 0x8d, 0x15], at(arg));
                        }
                        else
                        {
                            bytes.push(place === 0 ? 0xb9 : 0xba, ...u32(arg));
                        }
                    });
                }
                else
                {
                    for (const arg of [...args].reverse())
                    {
                        bytes.push(0x68, ...u32(typeof arg === 'string' ? at(arg) : arg));
                    }
                }
                operand([0xff, 0x15], iat(name));
            };
            // imul edi, edi, 31; add edi, eax
            const fold = ()=>bytes.push(0x6b, 0xff, 0x1f, 0x01, 0xc7);
            const foldWord = (/** @type {number} */ from)=>{
                operand([0x8b, 0x05], from);
                fold();
            };
            const store = (/** @type {number} */ to, /** @type {number} */ value)=>{
                operand([0xc7, 0x05], to, 4);
                bytes.push(...u32(value));
            };
            if (long)
            {
                bytes.push(0x48, 0x83, 0xec, 0x28); //                   sub rsp, 40
            }
            bytes.push(0x31, 0xff); //                                   xor edi, edi
            let shows = 0;
            for (let i = 0; i < count; i++)
            {
                const op = OPS[pick(OPS.length)];
                if (op === 'count')
                {
                    // Toward zero twice in three: the cursor shows and hides often.
                    const show = pick(3) === 0 ? shows >= 0 : shows < 0;
                    shows += show ? 1 : -1;
                    call('ShowCursor', [show ? [1, 5, -1][pick(3)] : 0]);
                    fold();
                }
                else if (op === 'put')
                {
                    call('SetCursorPos', [PLACES[pick(PLACES.length)],
                        PLACES[pick(PLACES.length)]]);
                    fold();
                }
                else if (op === 'read')
                {
                    store(at('point'), 0x5a5a5a5a);
                    store(at('point') + 4, 0x5a5a5a5a);
                    call('GetCursorPos', ['point']);
                    fold();
                    foldWord(at('point'));
                    foldWord(at('point') + 4);
                }
                else if (op === 'null')
                {
                    call('GetCursorPos', [0]);
                    fold();
                }
                else if (op === 'info')
                {
                    store(at('info'), infoSize);
                    call('GetCursorInfo', ['info']);
                    fold();
                    foldWord(at('info') + 4);
                    foldWord(at('info') + infoSize - 8);
                    foldWord(at('info') + infoSize - 4);
                }
                else
                {
                    const clip = CLIPS[pick(CLIPS.length)];
                    clip?.forEach((edge, place)=>store(at('rect') + place * 4, edge));
                    call('ClipCursor', [clip ? 'rect' : 0]);
                    fold();
                }
            }
            bytes.push(...long ? [0x89, 0xf9] : [0x57]); //              mov ecx, edi / push edi
            operand([0xff, 0x15], iat('ExitProcess'));
            return bytes;
        },
    });
}

/**
 * A run's exit code, how many of its calls to the two reached the host, and
 * what the page was told of the cursor.
 *
 * @param {Uint8Array} executable @param {Record<string, any>} [options]
 * @param {(app: any) => void} [during]  once the program is started
 */
async function run(executable, options = {}, during = undefined){
    const app = await createApp({ executable, ...options });
    /** Each time the page was told to show or hide the cursor. @type {boolean[]} */
    const shown = [];
    app.on('cursor', (/** @type {any} */ cursor)=>shown.push(cursor?.shown !== false));
    try
    {
        const running = app.run({ timeoutMs: 100_000 });
        during?.(app);
        const code = (await running) >>> 0;
        const bridge = /** @type {any[]} */ (app.diagnostics())
            .find(layer=>layer.name === 'bridge');
        const calls = (bridge?.metrics?.byFunction ?? [])
            .map((/** @type {string} */ line)=>line.split(' '))
            .filter((/** @type {string[]} */ [name])=>/!(GetCursorPos|ShowCursor)$/.test(name))
            .reduce((/** @type {number} */ sum, /** @type {string[]} */ parts)=>
                sum + Number(parts[1]), 0);
        return { code, calls, shown };
    }
    finally
    {
        await app.dispose();
    }
}

const IN_HOST = { win32: { userWords: false } };

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded cursor programs answer alike in the guest and in the host at ${bits} bits`,
        { timeout: 300_000 }, async()=>{
            for (const seed of [1, 2, 3, 4])
            {
                const executable = cursorProgram(seed, 400, bits);
                const inGuest = await run(executable);
                const inHost = await run(executable, IN_HOST);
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
    code: ({ iat, at })=>assemble(/** @type {any[]} */ ([
        { label: 'again' },
        0x68, ...u32(at('point')), 0xff, 0x15, ...u32(iat('GetCursorPos')),
        0xa1, ...u32(at('point')), //                                mov eax, [point]
        0x3b, 0x05, ...u32(at('point') + 4), //                      cmp eax, [point+4]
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
            const { code, calls } = await run(watcher(), { cpu: { cores } }, app=>{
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
    code: ({ iat, at, code })=>{
        const show = (/** @type {number} */ on)=>[0x6a, on, 0xff, 0x15, ...u32(iat('ShowCursor'))];
        /** @type {number[]} */
        const main = [];
        for (let i = 0; i < THREADS; i++)
        {
            main.push(0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_AT)),
                0x6a, 0x00, 0x6a, 0x00, 0xff, 0x15, ...u32(iat('CreateThread')),
                0xa3, ...u32(at('threads') + 4 * i));
        }
        for (let i = 0; i < THREADS; i++)
        {
            main.push(0x6a, 0xff, 0xff, 0x35, ...u32(at('threads') + 4 * i),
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
        const { code, calls } = await run(counters(), { cpu: { cores: 3 } });
        assert.equal(code, THREADS * ROUNDS + 1);
        assert.ok(calls * 2 < THREADS * ROUNDS * 5, `${calls} of ${THREADS * ROUNDS * 5} crossed`);
    });
