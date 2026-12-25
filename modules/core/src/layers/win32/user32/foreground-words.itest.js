/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetForegroundWindow in the guest (`inguest.js`), from the word the run's
 * thread keeps in each process's memory (`manager.js`'s `mirror`), against
 * the host's own (`win32.userWords: false`).
 *
 * Seeded programs at both widths show, hide, activate, destroy and make
 * windows again, and ask after each. Then two processes, each in a worker of
 * its own: one sees the other's window the moment it is told it stands, and
 * never one that is gone, whether its process let it go, ended, or was ended
 * by the first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { at, held, random, run as runProgram, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const ASKS = /!GetForegroundWindow$/;
const IN_HOST = { win32: { userWords: false } };

/** A run with the guest's words, unless its options say otherwise. @type {typeof runProgram} */
const run = (executable, crossed, options = {}, during = undefined)=>runProgram(executable, crossed,
    { ...options, win32: { userWords: true, ...options.win32 } }, during);
const [WS_POPUP, WS_VISIBLE_POPUP] = [0x80000000, 0x90000000];
const OPS = ['foreground', 'foreground', 'show', 'hide', 'active', 'focus', 'make', 'destroy',
    'desktop'];

/** @param {number} seed @param {number} count @param {32 | 64} bits */
function windowsProgram(seed, count, bits){
    const pick = random(seed);
    const slots = ['w0', 'w1', 'w2'];
    return widthProgram(bits, {
        imports: { 'USER32.dll': ['CreateWindowExA', 'DestroyWindow', 'ShowWindow',
            'SetForegroundWindow', 'SetActiveWindow', 'SetFocus', 'GetForegroundWindow',
            'GetDesktopWindow'], 'KERNEL32.dll': ['ExitProcess'] },
        data: { w0: 8, w1: 8, w2: 8, desktop: 8 }, text: { name: 'STATIC' },
    }, w=>{
        w.call('GetForegroundWindow');
        w.fold();
        w.call('GetDesktopWindow');
        w.keep('desktop');
        for (let i = 0; i < count; i++)
        {
            const op = OPS[pick(OPS.length)];
            const slot = slots[pick(slots.length)];
            if (op === 'make')
            {
                w.call('CreateWindowExA', [0, at('name'), at('name'),
                    pick(4) === 0 ? WS_POPUP : WS_VISIBLE_POPUP, 0, 0, 50, 50, 0, 0, 0, 0]);
                w.keep(slot);
            }
            else
            {
                w.call(...(/** @type {Record<string, [string, any[]]>} */ ({
                    foreground: ['SetForegroundWindow', [held(slot)]],
                    show: ['ShowWindow', [held(slot), 5]],
                    hide: ['ShowWindow', [held(slot), 0]],
                    active: ['SetActiveWindow', [held(slot)]],
                    focus: ['SetFocus', [held(slot)]],
                    destroy: ['DestroyWindow', [held(slot)]],
                    desktop: ['SetForegroundWindow', [held('desktop')]],
                }))[op]);
            }
            w.fold();
            for (let ask = 0; ask < 3; ask++)
            {
                w.call('GetForegroundWindow');
                w.fold();
            }
        }
        w.exit();
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded window programs answer alike in the guest and in the host at ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            /** What each ended with: the fold of its answers, no two the same. */
            const codes = new Set();
            for (const seed of [1, 2, 3, 4])
            {
                const executable = windowsProgram(seed, 150, bits);
                const inGuest = await run(executable, ASKS);
                const inHost = await run(executable, ASKS, IN_HOST);
                assert.equal(inGuest.code, inHost.code, `seed ${seed}: the answers differ`);
                assert.ok(inGuest.calls * 2 < inHost.calls, `seed ${seed}: ${inGuest.calls} calls`
                    + ` crossed with the guest's answers, ${inHost.calls} without`);
                codes.add(inGuest.code);
            }
            assert.equal(codes.size, 4);
        });
}

const INFINITE = 0xffffffff;
const EVENTS = ['stands', 'leave', 'left'];
/** Made by whichever is first, opened by the other. @param {Writer} w */
const openEvents = w=>EVENTS.forEach(name=>{
    w.call('CreateEventA', [0, 0, 0, at(`${name}Name`)]);
    w.keep(name);
});
const EVENT_DATA = { stands: 8, leave: 8, left: 8 };
const EVENT_NAMES = Object.fromEntries(EVENTS.map(name=>[`${name}Name`, `foreground-${name}`]));

/** A window of its own, told to stand; let go when told to, and then its end. */
const other = widthProgram(32, {
    imports: { 'USER32.dll': ['CreateWindowExA', 'DestroyWindow'],
        'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'ExitProcess'] },
    data: { window: 8, ...EVENT_DATA }, text: { name: 'STATIC', title: 'Other', ...EVENT_NAMES },
}, w=>{
    openEvents(w);
    w.call('CreateWindowExA', [0, at('name'), at('title'), WS_VISIBLE_POPUP, 0, 0, 50, 50, 0, 0,
        0, 0]);
    w.keep('window');
    w.call('SetEvent', [held('stands')]);
    w.call('WaitForSingleObject', [held('leave'), INFINITE]);
    w.call('DestroyWindow', [held('window')]);
    w.call('SetEvent', [held('left')]);
    w.call('WaitForSingleObject', [held('leave'), INFINITE]);
    w.exit();
});

/** @typedef {import('../../../../../../tools/fixtures/width-program.mjs').Writer} Writer */
/** @param {Writer} w */
const letGo = w=>{
    w.call('SetEvent', [held('leave')]);
    w.call('WaitForSingleObject', [held('left'), INFINITE]);
};
/** @param {Writer} w */
const letEnd = w=>{
    w.call('SetEvent', [held('leave')]);
    w.call('WaitForSingleObject', [held('started'), INFINITE]);
};
/**
 * How the other's window goes, up to where it is gone (`gone`), and what is
 * left to do for its process to end.
 *
 * @type {Record<string, { gone: (w: Writer) => void, after?: (w: Writer) => void }>}
 */
const ENDS = {
    'its process let it go': { gone: letGo, after: letEnd },
    'its process ended': { gone: w=>{
        letGo(w);
        letEnd(w);
    } },
    'its process was terminated': { gone: w=>{
        w.call('TerminateProcess', [held('started'), 1]);
        w.call('WaitForSingleObject', [held('started'), INFINITE]);
    } },
};

const ROUNDS = 3;
/** @param {typeof ENDS[string]} end */
const watching = ({ gone, after })=>widthProgram(32, {
    imports: { 'USER32.dll': ['CreateWindowExA', 'GetForegroundWindow', 'FindWindowA',
        'SetForegroundWindow'],
    'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'CreateProcessA',
        'TerminateProcess', 'ExitProcess'] },
    data: { mine: 8, theirs: 8, asked: 8, startup: 68, started: 16, ...EVENT_DATA },
    text: { name: 'STATIC', title: 'Other', path: 'C:\\App\\other.exe', ...EVENT_NAMES },
}, w=>{
    /** Whether the foreground window is each of the two, asked three times. */
    const ask = ()=>{
        for (let i = 0; i < 3; i++)
        {
            w.call('GetForegroundWindow');
            w.keep('asked');
            w.foldSame('asked', 'theirs');
            w.foldSame('asked', 'mine');
        }
    };
    openEvents(w);
    w.call('CreateWindowExA', [0, at('name'), 0, WS_VISIBLE_POPUP, 0, 0, 50, 50, 0, 0, 0, 0]);
    w.keep('mine');
    w.store('startup', 0, 68);
    for (let round = 0; round < ROUNDS; round++)
    {
        w.call('CreateProcessA', [at('path'), 0, 0, 0, 0, 0, 0, 0, at('startup'), at('started')]);
        w.call('WaitForSingleObject', [held('stands'), INFINITE]);
        w.call('FindWindowA', [0, at('title')]);
        w.keep('theirs');
        ask();
        gone(w);
        // Gone: never theirs, and mine once it is given the foreground.
        for (let i = 0; i < 3; i++)
        {
            w.call('GetForegroundWindow');
            w.keep('asked');
            w.foldSame('asked', 'theirs');
        }
        w.call('SetForegroundWindow', [held('mine')]);
        ask();
        after?.(w);
    }
    w.exit();
});

/** The exit code of a program that saw what it should: `folds` in the order made. */
const EXPECTED = Array.from({ length: ROUNDS }, ()=>[1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 1])
    .flat().reduce((code, same)=>(Math.imul(code, 31) + same) >>> 0, 0);

for (const [how, end] of Object.entries(ENDS))
{
    test(`another process's window is the foreground one while it stands and not once ${how}`,
        { timeout: 90_000 }, async()=>{
            const executable = watching(end);
            const options = { concurrency: 2, imagePath: 'C:\\App\\watching.exe',
                files: [{ path: 'C:\\App\\other.exe', bytes: other }] };
            assert.equal((await run(executable, ASKS, { ...options, ...IN_HOST })).code, EXPECTED,
                'asked of the host');
            const { code, calls } = await run(executable, ASKS, options);
            assert.equal(code, EXPECTED, 'asked in the guest');
            // Three while no window is the run's; the rest are the word's.
            assert.ok(calls <= ROUNDS * 3, `${calls} asks crossed`);
        });
}

test('the word of a process whose worker died without a word is written no more',
    { timeout: 25_000 }, async t=>{
        /** @type {any} */
        let memory;
        const app = await createApp({ executable: watching({ gone: w=>
            w.call('WaitForSingleObject', [held('started'), INFINITE]) }),
        concurrency: 2, win32: { userWords: true }, imagePath: 'C:\\App\\watching.exe',
        files: [{ path: 'C:\\App\\other.exe', bytes: other }],
        onRunMemory: given=>{
            memory = given;
        } });
        t.after(()=>app.dispose());
        app.on('error', ()=>{});
        /** What a dead process's frame holds once it is another's. */
        const THEIRS = 0x5a5a5a5a;
        /** @type {Record<string, any>} */
        let windows = {};
        /** @type {{ worker: any, word: Int32Array | null }} */
        const dead = { worker: null, word: null };
        const joining = memory.attach.bind(memory);
        t.mock.method(memory, 'attach', (/** @type {any} */ worker, /** @type {any} */ setup)=>{
            windows = setup.handlers.windows;
            if (/other[.]exe$/.test(setup.extra?.options?.imagePath ?? '') && !dead.worker)
            {
                dead.worker = worker;
                const { mirror } = windows;
                windows.mirror = (/** @type {number} */ id, /** @type {number} */ place)=>{
                    dead.word = new Int32Array(memory.memory.buffer, place, 1);
                    return mirror(id, place);
                };
            }
            return joining(worker, setup);
        });
        const ending = memory.end.bind(memory);
        const ended = new Promise(resolve=>t.mock.method(memory, 'end',
            (/** @type {any} */ worker)=>{
                if (worker === dead.worker && dead.word)
                {
                    // Its frames may be anybody's from here on, and the foreground moves.
                    Atomics.store(dead.word, 0, THEIRS);
                    windows.setForeground(0);
                    resolve(Atomics.load(dead.word, 0));
                }
                return ending(worker);
            }));
        /** Why the run ended, if it did before the other stood. @type {unknown} */
        let over = null;
        app.run({ timeoutMs: 50_000 }).then((/** @type {number} */ code)=>{
            over ??= `the run ended with ${code}`;
        }, (/** @type {unknown} */ e)=>{
            over ??= e;
        });
        while (!dead.word || Atomics.load(dead.word, 0) === 0)
        {
            // Past the test's time too: a wait nobody ends would keep the file from ending.
            assert.equal(over, null);
            t.signal.throwIfAborted();
            await new Promise(resolve=>setTimeout(resolve, 10));
        }
        await dead.worker.terminate();
        assert.equal(await ended, THEIRS);
    });
