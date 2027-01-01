/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * PeekMessage of an empty queue in the guest (`inguest.js`, `user-words.js`)
 * against the host's own, at both widths: the gate of the second path.
 *
 * A thread's word says its queue is empty from a look that found nothing
 * until something may be there. CAUSES lists everything that must clear it,
 * a program for each: the queue is looked at until it rests, the cause comes,
 * and the messages that follow fold into the exit code, the same as with
 * every look in the host (`win32.userWords: false`). A cause that cleared
 * nothing is a message that never comes. Then what comes from outside the
 * program: the page's pointer and keys and a low-level hook's look at them,
 * on one executor and on two, and another process's message.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, run as runProgram, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../../../../tools/fixtures/width-program.mjs').Writer} Writer */

const PEEKS = /!PeekMessage[AW]$/;
const IN_HOST = { win32: { userWords: false } };

/** A run with the guest's words, unless its options say otherwise. @type {typeof runProgram} */
const run = (executable, crossed, options = {}, during = undefined)=>runProgram(executable, crossed,
    { ...options, win32: { userWords: true, ...options.win32 } }, during);
const APP = 0x8000;
const [WM_TIMER, WM_MOUSEMOVE, WM_MOUSEHOVER, WM_KEYDOWN] = [0x113, 0x200, 0x2a1, 0x100];
const [SW_HIDE, SW_SHOWNA] = [0, 8];
const RDW_INTERNALPAINT = 2;
const WH_KEYBOARD_LL = 13;
const GWL_STYLE = -16;
const INFINITE = 0xffffffff;
const WS_VISIBLE_POPUP = 0x90000000;
const WS_POPUP = 0x80000000;

/** Where MSG keeps the message and its wParam. @param {Writer} w */
const MESSAGE = w=>(w.long ? 8 : 4);
/** @param {Writer} w */
const WPARAM = w=>(w.long ? 16 : 8);

let labels = 0;
/** @param {Writer} w @param {string} [name] */
const peek = (w, name = 'PeekMessageA')=>w.call(name, [at('msg'), 0, 0, 0, 1]);

/** Takes and dispatches until nothing is left, then looks three times more. @param {Writer} w */
const rest = w=>{
    const id = labels++;
    w.label(`take${id}`);
    peek(w);
    w.test();
    w.jump('jz', `none${id}`);
    w.foldWord('msg', MESSAGE(w));
    w.foldWord('msg', WPARAM(w));
    w.call('DispatchMessageA', [at('msg')]);
    w.jump('jmp', `take${id}`);
    w.label(`none${id}`);
    for (const name of ['PeekMessageA', 'PeekMessageW', 'PeekMessageA'])
    {
        peek(w, name);
        w.fold();
    }
};

/** Looks until `message` comes. @param {Writer} w @param {number} message */
const awaitMessage = (w, message)=>{
    const id = labels++;
    w.label(`await${id}`);
    peek(w);
    w.test();
    w.jump('jz', `await${id}`);
    w.compare('msg', MESSAGE(w), message);
    w.jump('jnz', `await${id}`);
};

/** Looks and dispatches until a routine has set `done`. @param {Writer} w */
const awaitDone = w=>{
    const id = labels++;
    w.label(`await${id}`);
    peek(w);
    w.compare('done', 0, 1);
    w.jump('jnz', `await${id}`);
};

/** @param {Writer} w @param {string} routine */
const inThread = (w, routine)=>{
    w.store('done', 0, 0);
    w.call('CreateThread', [0, 0, at(routine), 0, 0, 0]);
    w.keep('thread');
    awaitDone(w);
    w.call('WaitForSingleObject', [held('thread'), INFINITE]);
};

/**
 * Everything that must clear a resting queue's word, by what does it.
 *
 * @type {Record<string, (w: Writer) => void>}
 */
const CAUSES = {
    'a message posted to a window': w=>w.call('PostMessageA', [held('window'), APP + 1, 3, 4]),
    'a message posted to the thread': w=>
        w.call('PostThreadMessageA', [held('id'), APP + 2, 5, 6]),
    'a quit': w=>w.call('PostQuitMessage', [7]),
    'an area invalidated': w=>w.call('InvalidateRect', [held('window'), 0, 1]),
    'an internal paint': w=>
        w.call('RedrawWindow', [held('window'), 0, 0, RDW_INTERNALPAINT]),
    'a window shown that owed a paint while hidden': w=>{
        w.call('InvalidateRect', [held('hidden'), 0, 1]);
        rest(w);
        w.call('ShowWindow', [held('hidden'), SW_SHOWNA]);
        rest(w);
        w.call('ShowWindow', [held('hidden'), SW_HIDE]);
    },
    'a window made visible by its style alone, a paint owed': w=>{
        w.call('InvalidateRect', [held('hidden'), 0, 1]);
        rest(w);
        w.call('SetWindowLongA', [held('hidden'), GWL_STYLE, WS_VISIBLE_POPUP]);
        rest(w);
        w.call('SetWindowLongA', [held('hidden'), GWL_STYLE, WS_POPUP]);
    },
    'a window moved off another': w=>{
        w.call('ShowWindow', [held('hidden'), SW_SHOWNA]);
        rest(w);
        w.call('SetWindowPos', [held('hidden'), 0, 200, 200, 50, 50, 0x14]);
        rest(w);
        w.call('ShowWindow', [held('hidden'), SW_HIDE]);
    },
    'a timer': w=>{
        w.call('SetTimer', [held('window'), 9, 10, 0]);
        awaitMessage(w, WM_TIMER);
        w.call('KillTimer', [held('window'), 9]);
        rest(w);
    },
    'a hover, posted once its time has come': w=>{
        w.call('SetCursorPos', [20, 20]);
        rest(w);
        w.store('track', 0, w.long ? 24 : 16);
        w.store('track', 4, 1);
        w.load('window');
        w.keep('track', 8);
        w.store('track', w.long ? 16 : 12, 10);
        w.call('TrackMouseEvent', [at('track')]);
        awaitMessage(w, WM_MOUSEHOVER);
        rest(w);
    },
    'a message another thread sent': w=>inThread(w, 'sends'),
    'a message another thread sent and did not wait for': w=>inThread(w, 'notifies'),
    'a message another thread posted': w=>{
        w.call('CreateThread', [0, 0, at('posts'), 0, 0, 0]);
        w.keep('thread');
        awaitMessage(w, APP + 5);
        w.call('WaitForSingleObject', [held('thread'), INFINITE]);
    },
};
/** Come with the clock: how many looks there are until then is the machine's speed. */
const TIMED = ['a timer', 'a hover, posted once its time has come'];

const USER32 = ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA', 'PeekMessageA',
    'PeekMessageW', 'GetMessageA', 'DispatchMessageA', 'PostMessageA', 'PostThreadMessageA',
    'PostQuitMessage',
    'InvalidateRect', 'RedrawWindow', 'ShowWindow', 'SetWindowPos', 'SetTimer', 'KillTimer',
    'SetCursorPos', 'TrackMouseEvent', 'SendMessageA', 'SendNotifyMessageA',
    'SetWindowsHookExA', 'SetWindowLongA'];
const KERNEL32 = ['CreateThread', 'WaitForSingleObject', 'GetCurrentThreadId', 'ExitProcess',
    'GetProcAddress', 'GetModuleHandleA', 'CreateProcessA'];

/**
 * A program with a window and a hidden one, both DefWindowProc's.
 *
 * @param {32 | 64} bits @param {(w: Writer) => void} body
 */
const program = (bits, body)=>widthProgram(bits, {
    imports: { 'USER32.dll': USER32, 'KERNEL32.dll': KERNEL32 },
    data: { msg: 48, window: 8, hidden: 8, thread: 8, id: 8, done: 4, track: 24, wndclass: 80,
        procedure: 8, startup: 68, started: 16 },
    text: { poster: 'C:\\App\\poster.exe', name: 'BottlifyQueue', user32: 'USER32.dll',
        procedureName: 'DefWindowProcA' },
    routines: {
        sends: { args: 1, body: w=>{
            w.call('SendMessageA', [held('window'), APP + 3, 1, 2]);
            w.store('done', 0, 1);
        } },
        notifies: { args: 1, body: w=>{
            w.call('SendNotifyMessageA', [held('window'), APP + 4, 1, 2]);
            w.store('done', 0, 1);
        } },
        posts: { args: 1, body: w=>w.call('PostMessageA', [held('window'), APP + 5, 1, 2]) },
        hook: { args: 3, body: w=>w.store('done', 0, 1) },
    },
}, w=>{
    w.call('GetCurrentThreadId');
    w.keep('id');
    w.call('GetModuleHandleA', [at('user32')]);
    w.keep('procedure');
    w.call('GetProcAddress', [held('procedure'), at('procedureName')]);
    // WNDCLASSA: style, lpfnWndProc ... lpszClassName last.
    w.keep('wndclass', w.long ? 8 : 4);
    w.address('name');
    w.keep('wndclass', w.long ? 64 : 36);
    w.call('RegisterClassA', [at('wndclass')]);
    for (const [name, style] of /** @type {const} */ ([['window', WS_VISIBLE_POPUP],
        ['hidden', WS_POPUP]]))
    {
        w.call('CreateWindowExA', [0, at('name'), at('name'), style, 0, 0, 100, 100, 0, 0, 0, 0]);
        w.keep(name);
    }
    rest(w);
    body(w);
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [name, cause] of Object.entries(CAUSES))
    {
        test(`${name} is found by a look at a queue that rested, at ${bits} bits`,
            { timeout: 60_000 }, async()=>{
                const executable = program(bits, w=>{
                    for (let round = 0; round < 3; round++)
                    {
                        cause(w);
                        rest(w);
                    }
                });
                const inGuest = await run(executable, PEEKS);
                const inHost = await run(executable, PEEKS, IN_HOST);
                assert.equal(inGuest.code, inHost.code, 'the messages differ');
                assert.ok(TIMED.includes(name) || inGuest.calls < inHost.calls,
                    `${inGuest.calls} looks crossed with the guest's answers, ${
                        inHost.calls} without`);
            });
    }
}

test('a look that filters by window is the host\'s, one that filters by message the guest\'s',
    { timeout: 60_000 }, async()=>{
        const looks = 50;
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const { calls, looks: why } = await run(program(bits, w=>{
                for (let i = 0; i < looks; i++)
                {
                    w.call('PeekMessageA', [at('msg'), held('window'), 0, 0, 1]);
                    w.call('PeekMessageA', [at('msg'), 0, APP, APP + 9, 0]);
                    w.call('PeekMessageA', [at('msg'), 0, 0, 0, 0]);
                }
            }), PEEKS);
            assert.ok(calls >= looks && calls < looks + 20, `${bits} bits: ${calls} of`
                + ` ${looks * 3} looks crossed`);
            // Why each look crossed, none missed (`win32.looks` in a game's report).
            assert.equal(why.filtered, looks);
            assert.equal(why.timed, 0);
            assert.equal(why.found + why.filtered + why.emptied, calls);
        }
    });

test('the look after the last message was taken is the guest\'s, however it was taken',
    { timeout: 60_000 }, async()=>{
        const TURNS = 50;
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const executable = program(bits, w=>{
                for (let turn = 0; turn < TURNS; turn++)
                {
                    w.call('PostMessageA', [held('window'), APP + 1, turn, 4]);
                    w.call('PostMessageA', [held('window'), APP + 2, turn, 4]);
                    peek(w);
                    w.foldWord('msg', WPARAM(w));
                    turn % 2 === 0 ? peek(w) : w.call('GetMessageA', [at('msg'), 0, 0, 0]);
                    w.foldWord('msg', MESSAGE(w));
                    peek(w);
                    w.fold();
                }
            });
            const inGuest = await run(executable, PEEKS);
            assert.equal(inGuest.code, (await run(executable, PEEKS, IN_HOST)).code);
            assert.ok(inGuest.looks.emptied < 5, `${inGuest.looks.emptied} of ${TURNS}`);
        }
    });

test('while a timer is set, a look before it is due is the guest\'s', { timeout: 60_000 },
    async()=>{
        const TICKS = 6;
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const executable = program(bits, w=>{
                w.call('SetTimer', [held('window'), 9, 30, 0]);
                for (let tick = 0; tick < TICKS; tick++)
                {
                    awaitMessage(w, WM_TIMER);
                }
                // A sooner one than the word names, and then none.
                w.call('SetTimer', [held('window'), 10, 60_000, 0]);
                w.call('KillTimer', [held('window'), 9]);
                rest(w);
                w.call('SetTimer', [held('window'), 11, 10, 0]);
                awaitMessage(w, WM_TIMER);
                w.foldWord('msg', WPARAM(w));
                w.call('KillTimer', [held('window'), 11]);
                rest(w);
            });
            const inGuest = await run(executable, PEEKS);
            assert.equal(inGuest.code, (await run(executable, PEEKS, IN_HOST)).code);
            assert.ok(inGuest.calls < 60, `${bits} bits: ${inGuest.calls} looks crossed, by`
                + ` ${JSON.stringify(inGuest.looks)}`);
        }
    });

/** What the page does until the program has seen it. @type {Record<string, any>} */
const OUTSIDE = {
    'the page\'s pointer': { message: WM_MOUSEMOVE,
        send: (/** @type {any} */ app, /** @type {number} */ n)=>
            app.input.send({ kind: 'pointerMove', x: 10 + n % 50, y: 12 }) },
    'the page\'s key': { message: WM_KEYDOWN,
        send: (/** @type {any} */ app, /** @type {number} */ n)=>
            app.input.send({ kind: 'key', code: 'KeyA', down: n % 2 === 0 }) },
    'a low-level hook\'s look at a key': { hook: true,
        send: (/** @type {any} */ app, /** @type {number} */ n)=>
            app.input.send({ kind: 'key', code: 'KeyA', down: n % 2 === 0 }) },
};

for (const [name, { message, hook, send }] of Object.entries(OUTSIDE))
{
    test(`${name} reaches a program that looks at a queue that rested, on one executor and on two`,
        { timeout: 60_000 }, async()=>{
            const executable = program(32, w=>{
                if (hook)
                {
                    w.call('SetWindowsHookExA', [WH_KEYBOARD_LL, at('hook'), 0, 0]);
                    awaitDone(w);
                }
                else
                {
                    awaitMessage(w, message);
                }
            });
            for (const cores of [1, 2])
            {
                let sent = 0;
                await run(executable, PEEKS, { cpu: { cores } }, app=>{
                    const sending = setInterval(()=>send(app, sent++), 20);
                    return ()=>clearInterval(sending);
                });
                assert.ok(sent > 0);
            }
        });
}

test('a message another process posts reaches a program that looks at a queue that rested',
    { timeout: 60_000 }, async()=>{
        const poster = widthProgram(32, {
            imports: { 'USER32.dll': ['FindWindowA', 'PostMessageA'],
                'KERNEL32.dll': ['ExitProcess', 'Sleep'] },
            data: { window: 8 }, text: { name: 'BottlifyQueue' },
        }, w=>{
            w.call('Sleep', [50]);
            w.call('FindWindowA', [at('name'), 0]);
            w.keep('window');
            w.call('PostMessageA', [held('window'), APP + 8, 1, 2]);
            w.exit();
        });
        const looking = program(32, w=>{
            w.store('startup', 0, 68);
            w.call('CreateProcessA', [at('poster'), 0, 0, 0, 0, 0, 0, 0, at('startup'),
                at('started')]);
            w.fold();
            rest(w);
            awaitMessage(w, APP + 8);
            // The run's code is the last process's to end: this one's.
            w.call('WaitForSingleObject', [held('started'), INFINITE]);
        });
        const files = [{ path: 'C:\\App\\poster.exe', bytes: poster }];
        const options = { concurrency: 2, imagePath: 'C:\\App\\looking.exe', files };
        const inGuest = await run(looking, PEEKS, options);
        assert.equal(inGuest.code, (await run(looking, PEEKS, { ...options, ...IN_HOST })).code);
    });
