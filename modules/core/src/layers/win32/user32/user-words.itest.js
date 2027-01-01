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
 * every call in the host (`win32.userWords: false`), and the guest's crossing fewer. The page is
 * told of the cursor as the program leaves it as a turn of the engine's begins, not of each
 * change between. Then the page's pointer
 * moves while a program reads the cursor, and threads on several executors
 * change the count together.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME, at, held, random, run as runProgram, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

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
        /** @type {string | typeof FRAME} */
        let into = FRAME;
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
                // On the stack three times in four, as a program has it; else in its data.
                into = pick(4) === 0 ? 'point' : FRAME;
                w.store(into, 0, 0x5a5a5a5a);
                w.store(into, 4, 0x5a5a5a5a);
                w.call('GetCursorPos', [at(into)]);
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
            for (const offset of op === 'read' ? [0, 4]
                : op === 'info' ? [4, infoSize - 8, infoSize - 4] : [])
            {
                w.foldWord(op === 'read' ? into : 'info', offset);
            }
        }
        w.exit();
    });
}

const IN_HOST = { win32: { userWords: false } };

/** A run with the guest's words, unless its options say otherwise. @type {typeof runProgram} */
const run = (executable, crossed, options = {}, during = undefined)=>runProgram(executable, crossed,
    { ...options, win32: { userWords: true, ...options.win32 } }, during);

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded cursor programs answer alike in the guest and in the host at ${bits} bits`,
        { timeout: 300_000 }, async()=>{
            /** What each ended with: the fold of its answers, no two the same. */
            const codes = new Set();
            for (const seed of [1, 2, 3, 4])
            {
                const executable = cursorProgram(seed, 400, bits);
                const inGuest = await run(executable, CROSSED);
                const inHost = await run(executable, CROSSED, IN_HOST);
                assert.equal(inGuest.code, inHost.code, `seed ${seed}: the answers differ`);
                assert.ok(inHost.shown.length > 4, `seed ${seed}: shown and hidden`);
                assert.ok(inGuest.shown.length <= inHost.shown.length, `seed ${seed}: told less`);
                assert.equal(inGuest.shown.at(-1) ?? true, true, `seed ${seed}: at the end`);
                assert.equal(inHost.shown.at(-1), true, `seed ${seed}: at the end`);
                assert.ok(inGuest.calls * 2 < inHost.calls, `seed ${seed}: ${inGuest.calls} calls`
                    + ` crossed with the guest's answers, ${inHost.calls} without`);
                codes.add(inGuest.code);
            }
            assert.equal(codes.size, 4);
        });
}

/** Pointers GetCursorPos may be given: whole, and bad in each way one can be. */
const POINTERS = {
    'its stack': { stack: true }, 'its data': { data: true }, 'a heap page': { page: 0 },
    'null': { value: 0 }, 'the first page': { value: 0x10 }, 'the last bytes': { value: -4 },
    'half a page past what is committed': { page: 0xffc }, 'a page not committed': { page: 0x1000 },
    'a page read-only': { page: 0, protect: 2 }, 'a page closed': { page: 0, protect: 1 },
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [name, given] of Object.entries(POINTERS))
    {
        const { stack, data, page, protect, value } = /** @type {any} */ (given);
        test(`GetCursorPos into ${name} ends alike in the guest and in the host at ${bits} bits`,
            { timeout: 60_000 }, async()=>{
                const executable = widthProgram(bits, {
                    imports: { 'USER32.dll': ['GetCursorPos', 'SetCursorPos'],
                        'KERNEL32.dll': ['VirtualAlloc', 'VirtualProtect', 'SetLastError',
                            'GetLastError', 'ExitProcess'] },
                    data: { page: 8, old: 8, point: 8 },
                }, w=>{
                    w.call('SetCursorPos', [31, 17]);
                    w.call('VirtualAlloc', [0, 0x2000, 0x2000, 4]);
                    w.keep('page');
                    w.call('VirtualAlloc', [held('page'), 0x1000, 0x1000, 4]);
                    if (protect)
                    {
                        w.call('VirtualProtect', [held('page'), 0x1000, protect, at('old')]);
                    }
                    w.add('page', page ?? 0);
                    w.call('SetLastError', [7]);
                    w.call('GetCursorPos', [stack ? at(FRAME) : data ? at('point')
                        : value === undefined ? held('page') : value]);
                    w.fold();
                    w.call('GetLastError');
                    w.fold();
                    if (stack || data)
                    {
                        w.foldWord(stack ? FRAME : 'point', 0);
                        w.foldWord(stack ? FRAME : 'point', 4);
                    }
                    w.exit();
                });
                const ends = (/** @type {any} */ options)=>run(executable, CROSSED, options)
                    .then(({ code, calls })=>({ code, calls }), e=>({ stopped: e.message }));
                const inGuest = await ends({});
                const inHost = await ends(IN_HOST);
                assert.equal(JSON.stringify({ ...inGuest, calls: 0 }),
                    JSON.stringify({ ...inHost, calls: 0 }));
                assert.equal(/** @type {any} */ (inGuest).calls ?? 1, stack ? 0 : 1);
                if (name === 'null')
                {
                    assert.equal(/** @type {any} */ (inHost).code, 998, 'zero, ERROR_NOACCESS');
                }
            });
    }
}

/** Where the page's pointer ends, which the program waits to read. */
const LAST = 400;

/** Reads the cursor until it is at (LAST, LAST): exits 1, or 2 where x was ever not y. */
const watcher = (/** @type {32 | 64} */ bits)=>widthProgram(bits, {
    imports: { 'USER32.dll': ['GetCursorPos'], 'KERNEL32.dll': ['ExitProcess'] },
    data: { x: 4, y: 4 },
}, w=>{
    w.label('again');
    w.call('GetCursorPos', [at(FRAME)]);
    w.copy(FRAME, 0, 'x');
    w.copy(FRAME, 4, 'y');
    w.compareWords('x', 'y');
    w.jump('jnz', 'torn');
    w.compare('x', 0, LAST);
    w.jump('jnz', 'again');
    w.call('ExitProcess', [1]);
    w.label('torn');
    w.call('ExitProcess', [2]);
});

const [THREADS, ROUNDS] = [3, 4000];

/** Threads that each hide twice and show three times a round; exits with the count after one more. */
const counters = (/** @type {32 | 64} */ bits)=>{
    const threads = Array.from({ length: THREADS }, (_, i)=>i);
    return widthProgram(bits, {
        imports: { 'USER32.dll': ['ShowCursor'],
            'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
        data: Object.fromEntries(threads.flatMap(i=>[[`thread${i}`, 8], [`rounds${i}`, 4]])),
        routines: Object.fromEntries(threads.map(i=>[`counts${i}`, { args: 1, body: w=>{
            w.label('round');
            [0, 0, 1, 1, 1].forEach(show=>w.call('ShowCursor', [show]));
            w.add(`rounds${i}`, 1);
            w.compare(`rounds${i}`, 0, ROUNDS);
            w.jump('jnz', 'round');
        } }])),
    }, w=>{
        for (const i of threads)
        {
            w.call('CreateThread', [0, 0, at(`counts${i}`), 0, 0, 0]);
            w.keep(`thread${i}`);
        }
        threads.forEach(i=>w.call('WaitForSingleObject', [held(`thread${i}`), 0xffffffff]));
        w.call('ShowCursor', [1]);
        w.fold();
        w.exit();
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a program reading the cursor in the guest sees each move of the page's pointer whole at ${
        bits} bits`, { timeout: 120_000 }, async()=>{
        for (const cores of [1, 2])
        {
            let sent = 0;
            const { code, calls } = await run(watcher(bits), CROSSED, { cpu: { cores } }, app=>{
                const moving = setInterval(()=>{
                    const place = sent < 40 ? sent * 7 % LAST : LAST;
                    app.input.send({ kind: 'pointerMove', x: place, y: place });
                    sent++;
                }, 2);
                return ()=>clearInterval(moving);
            });
            assert.equal(code, 1, `${cores} executors: x and y of one move`);
            assert.equal(calls, 0, `${cores} executors: no read crossed`);
        }
    });

    test(`threads on three executors showing and hiding together lose no step of the count at ${
        bits} bits`, { timeout: 120_000 }, async()=>{
        const { code, calls } = await run(counters(bits), CROSSED, { cpu: { cores: 3 } });
        assert.equal(code, THREADS * ROUNDS + 1);
        assert.ok(calls * 2 < THREADS * ROUNDS * 5, `${calls} of ${THREADS * ROUNDS * 5} crossed`);
    });
}

/** Long past what the program's clock is behind by as it starts, which a sleep makes up first. */
const SLEPT_MS = 3000;

/** Hides the cursor and shows it, `turns` times, then leaves it as `last` says and waits `ms`. */
const blinker = (/** @type {32 | 64} */ bits, /** @type {number} */ turns,
    /** @type {number} */ last, /** @type {number} */ ms)=>widthProgram(bits, {
    imports: { 'USER32.dll': ['ShowCursor'], 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
    data: { turn: 4 },
}, w=>{
    w.label('again');
    w.call('ShowCursor', [0]);
    w.call('ShowCursor', [1]);
    w.add('turn', 1);
    w.compare('turn', 0, turns);
    w.jump('jnz', 'again');
    w.call('ShowCursor', [last]);
    w.fold();
    w.call('Sleep', [ms]);
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a program that hides the cursor and shows it each frame asks the host of neither, and the`
        + ` page has it as it was left, at ${bits} bits`, { timeout: 90_000 }, async()=>{
        for (const last of [0, 1])
        {
            for (const cores of [1, 2])
            {
                const { code, calls, shown, shownAt } = await run(
                    blinker(bits, 500, last, SLEPT_MS), CROSSED, { cpu: { cores } });
                const said = `left ${last}, ${cores} executors`;
                assert.equal(calls, 0, said);
                assert.equal(code, (last ? 1 : -1) >>> 0, said);
                assert.equal(shown.at(-1) ?? true, true, `${said}: shown at the end`);
                if (last === 0)
                {
                    assert.equal(shown.at(-2), false, said);
                    const [hidden, ended] = shownAt.slice(-2);
                    assert.ok(ended - hidden > 200, `${said}: as the program slept`);
                }
            }
        }
    });
}

/** Hides the cursor, or shows it again too, and ends. @param {number[]} shows */
const hider = shows=>widthProgram(32, {
    imports: { 'USER32.dll': ['ShowCursor'], 'KERNEL32.dll': ['ExitProcess'] },
}, w=>{
    for (const show of shows)
    {
        w.call('ShowCursor', [show]);
        w.fold();
    }
    w.exit();
});
/** Runs the other to its end between hiding the cursor and showing it. */
const outer = widthProgram(32, {
    imports: { 'USER32.dll': ['ShowCursor', 'GetCursorPos', 'SetCursorPos'],
        'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'ExitProcess'] },
    data: { startup: 68, started: 16 }, text: { path: 'C:\\App\\hider.exe' },
}, w=>{
    w.store('startup', 0, 68);
    for (const show of [0, 1, 0])
    {
        w.call('ShowCursor', [show]);
        w.fold();
        w.call('SetCursorPos', [40 + show, 50]);
        w.call('CreateProcessA', [at('path'), 0, 0, 0, 0, 0, 0, 0, at('startup'), at('started')]);
        w.call('WaitForSingleObject', [held('started'), 0xffffffff]);
        w.call('GetCursorPos', [at(FRAME)]);
        w.foldWord(FRAME, 0);
        w.foldWord(FRAME, 4);
    }
    w.call('ShowCursor', [1]);
    w.fold();
    w.exit();
});

test('a program that ends with the cursor hidden leaves the page its own',
    { timeout: 60_000 }, async()=>{
        for (const shows of [[0], [0, 0, 1], [0, 1], [1, 0, 0, 0]])
        {
            const inGuest = await run(hider(shows), CROSSED);
            const inHost = await run(hider(shows), CROSSED, IN_HOST);
            assert.equal(inGuest.code, inHost.code);
            assert.equal(inHost.shown.at(-1), true, `${shows}: shown at the end`);
            assert.equal(inGuest.shown.at(-1) ?? true, true, `${shows}: and in the guest`);
        }
    });

test('two processes keep a count each, and one that ends gives the page the other\'s cursor',
    { timeout: 90_000 }, async()=>{
        for (const concurrency of [1, 2])
        {
            const options = { concurrency, imagePath: 'C:\\App\\outer.exe',
                files: [{ path: 'C:\\App\\hider.exe', bytes: hider([0, 0]) }] };
            const inGuest = await run(outer, CROSSED, options);
            const inHost = await run(outer, CROSSED, { ...options, ...IN_HOST });
            assert.equal(inGuest.code, inHost.code, `${concurrency} at once`);
            // Told of less where both changed between two turns, and of nothing else, in order.
            let met = 0;
            inHost.shown.forEach(one=>{ met += one === inGuest.shown[met] ? 1 : 0; });
            assert.equal(met, inGuest.shown.length, `${concurrency} at once: ${inGuest.shown}`);
            assert.deepEqual([inGuest.shown[0], inGuest.shown.includes(true),
                inGuest.shown.at(-1)], [false, true, true], `${concurrency} at once`);
            // Hidden, the other ended, its own again; shown, so too; hidden; all ended.
            assert.deepEqual(inHost.shown, [false, false, false, true, false, true, false, false,
                false, true], `${concurrency} at once`);
        }
    });
