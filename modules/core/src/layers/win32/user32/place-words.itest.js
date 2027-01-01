/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetWindowRect, GetClientRect, ClientToScreen, ScreenToClient, GetFocus and GetActiveWindow in
 * the guest (`inguest.js`), from what the host keeps of its windows (`user-words.js`), against the
 * host's own (`win32.userWords: false`).
 *
 * Seeded programs at both widths do to windows inside one another all that moves one, and ask
 * after each. Then threads read where a window lies as another moves it, on one executor and on
 * several: each answer is of one place it was at.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME, at, held, random, run as runProgram, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const ASKS = ['GetWindowRect', 'GetClientRect', 'ClientToScreen', 'ScreenToClient', 'GetFocus',
    'GetActiveWindow'];
const CROSSED = new RegExp(`!(${ASKS.join('|')})$`);
const IN_HOST = { win32: { userWords: false } };
const WS_VISIBLE = 0x10000000;
const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_OVERLAPPEDWINDOW = 0x00cf0000;
const [GWL_STYLE, GWL_EXSTYLE] = [-16, -20];
const SIZES = [0, 1, 40, 120, 333, 700];
const OPS = ['move', 'move', 'size', 'style', 'frame', 'show', 'hide', 'minimize', 'maximize',
    'restore', 'parent', 'menu', 'noMenu', 'items', 'make', 'destroy', 'focus', 'active',
    'foreground', 'title'];

/** @param {number} seed @param {number} count @param {32 | 64} bits */
function windowsProgram(seed, count, bits){
    const pick = random(seed);
    const slots = ['top', 'inner', 'inmost', 'popup'];
    const parents = { inner: 'top', inmost: 'inner' };
    return widthProgram(bits, {
        imports: { 'USER32.dll': [...ASKS, 'CreateWindowExA', 'DestroyWindow', 'ShowWindow',
            'SetWindowPos', 'SetWindowLongA', 'SetParent', 'SetMenu', 'CreateMenu', 'AppendMenuA',
            'SetFocus', 'SetActiveWindow', 'SetForegroundWindow', 'SetWindowTextA',
            'GetDesktopWindow'], 'KERNEL32.dll': ['ExitProcess'] },
        data: { top: 8, inner: 8, inmost: 8, popup: 8, desktop: 8, bar: 8, rect: 16 },
        text: { name: 'STATIC', other: 'Another' }, room: 0x40000,
    }, w=>{
        const place = ()=>[pick(600) - 100, pick(400) - 100, SIZES[pick(6)], SIZES[pick(6)]];
        /** @param {string} slot */
        const make = slot=>{
            const parent = /** @type {Record<string, string>} */ (parents)[slot];
            const style = parent ? WS_CHILD | WS_VISIBLE
                : [WS_POPUP, WS_OVERLAPPEDWINDOW][pick(2)] | (pick(4) === 0 ? 0 : WS_VISIBLE);
            w.call('CreateWindowExA', [0, at('name'), at('name'), style, ...place(),
                parent ? held(parent) : 0, 0, 0, 0]);
            w.keep(slot);
        };
        /** What each of them answers now, of `slot`. @param {string} slot */
        const ask = slot=>{
            for (const name of ASKS)
            {
                const into = pick(8) === 0 ? 'rect' : FRAME;
                const about = pick(20) === 0 ? 'desktop' : slot;
                const asks = !name.startsWith('GetF') && !name.startsWith('GetA');
                [0, 4, 8, 12].forEach(offset=>asks && w.store(into, offset, pick(1 << 24)));
                w.call(name, asks ? [held(about), at(into)] : []);
                w.fold();
                [0, 4, 8, 12].forEach(offset=>asks && w.foldWord(into, offset));
            }
        };
        w.call('GetDesktopWindow');
        w.keep('desktop');
        w.call('CreateMenu');
        w.keep('bar');
        slots.forEach(make);
        for (let i = 0; i < count; i++)
        {
            const op = OPS[pick(OPS.length)];
            const slot = slots[pick(slots.length)];
            if (op === 'make')
            {
                w.call('DestroyWindow', [held(slot)]);
                make(slot);
            }
            else
            {
                w.call(...(/** @type {Record<string, [string, any[]]>} */ ({
                    move: ['SetWindowPos', [held(slot), 0, ...place(), 0x15]],
                    size: ['SetWindowPos', [held(slot), 0, ...place(), 0x16]],
                    frame: ['SetWindowPos', [held(slot), 0, 0, 0, 0, 0, 0x37]],
                    style: ['SetWindowLongA', [held(slot), [GWL_STYLE, GWL_EXSTYLE][pick(2)],
                        [WS_VISIBLE, WS_VISIBLE | WS_OVERLAPPEDWINDOW, 0x200][pick(3)]
                            | (slot.startsWith('in') ? WS_CHILD : 0)]],
                    show: ['ShowWindow', [held(slot), 5]], hide: ['ShowWindow', [held(slot), 0]],
                    minimize: ['ShowWindow', [held(slot), 6]],
                    maximize: ['ShowWindow', [held(slot), 3]],
                    restore: ['ShowWindow', [held(slot), 9]],
                    parent: ['SetParent', [held('inmost'),
                        held(['top', 'inner', 'popup'][pick(3)])]],
                    menu: ['SetMenu', [held('top'), held('bar')]],
                    noMenu: ['SetMenu', [held('top'), 0]],
                    items: ['AppendMenuA', [held('bar'), 0, 7, at('name')]],
                    destroy: ['DestroyWindow', [held(slot)]],
                    focus: ['SetFocus', [held(slot)]],
                    active: ['SetActiveWindow', [held(slot)]],
                    foreground: ['SetForegroundWindow', [held(slot)]],
                    title: ['SetWindowTextA', [held(slot), at('other')]],
                }))[op]);
            }
            w.fold();
            const about = slots[pick(slots.length)];
            ask(about);
            ask(about);
            ask(slots[pick(slots.length)]);
            ask(about);
        }
        w.exit();
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded programs are told where their windows lie alike in the guest and in the host at ${
        bits} bits`, { timeout: 240_000 }, async()=>{
        /** What each ended with: the fold of its answers, no two the same. */
        const codes = new Set();
        for (const seed of [1, 2, 3, 4, 5, 6])
        {
            const executable = windowsProgram(seed, 60, bits);
            const inGuest = await runProgram(executable, CROSSED);
            const inHost = await runProgram(executable, CROSSED, IN_HOST);
            assert.equal(inGuest.code, inHost.code, `seed ${seed}: the answers differ`);
            // A window gone, one with a menu and the desktop are the host's each time.
            assert.ok(inGuest.calls * 5 < inHost.calls * 4, `seed ${seed}: ${inGuest.calls} calls`
                + ` crossed with the guest's answers, ${inHost.calls} without`);
            codes.add(inGuest.code);
        }
        assert.equal(codes.size, 6);
    });
}

/** @typedef {import('../../../../../../tools/fixtures/width-program.mjs').Writer} Writer */
const INFINITE = 0xffffffff;
const [MODE_BYTES, DM_SIZE, DM_FIELDS, DM_WIDTH, DM_HEIGHT] = [156, 36, 40, 108, 112];
const DM_PELS = 0x00180000;
/** Where the window of a test is made. @param {Writer} w @param {string} into @param {number} x */
const window = (w, into, x)=>{
    w.call('CreateWindowExA', [0, at('name'), at('name'), WS_POPUP | WS_VISIBLE, x, 10, 120, 90,
        0, 0, 0, 0]);
    w.keep(into);
};
/** Three answers of a call about a window, or of none, folded: the later are the guest's where it
 * answers. @param {Writer} w @param {string} name @param {string} [of] */
const thrice = (w, name, of)=>{
    for (let ask = 0; ask < 3; ask++)
    {
        w.call(name, of ? [held(of), at(FRAME)] : []);
        w.fold();
        of && [0, 4, 8, 12].forEach(offset=>w.foldWord(FRAME, offset));
    }
};
/**
 * What changes an answer and no field of the window it is of, each between two askings.
 *
 * @type {Record<string, (w: Writer) => void>}
 */
const CORNERS = {
    'a menu\'s bar that wraps as items are added': w=>{
        window(w, 'mine', 10);
        w.call('CreateMenu');
        w.keep('bar');
        w.call('SetMenu', [held('mine'), held('bar')]);
        for (let item = 0; item < 8; item++)
        {
            thrice(w, 'GetClientRect', 'mine');
            thrice(w, 'GetWindowRect', 'mine');
            w.call('AppendMenuA', [held('bar'), 0, 7 + item, at('name')]);
            item % 2 === 1 && w.call('DrawMenuBar', [held('mine')]);
        }
    },
    'a mode of the display': w=>{
        w.call('GetDesktopWindow');
        w.keep('mine');
        for (const [width, height] of [[800, 600], [640, 480]])
        {
            thrice(w, 'GetWindowRect', 'mine');
            thrice(w, 'GetClientRect', 'mine');
            w.store('mode', DM_SIZE, MODE_BYTES);
            w.store('mode', DM_FIELDS, DM_PELS);
            w.store('mode', DM_WIDTH, width);
            w.store('mode', DM_HEIGHT, height);
            w.call('ChangeDisplaySettingsA', [at('mode'), 0]);
            w.fold();
        }
        thrice(w, 'GetWindowRect', 'mine');
    },
    'a window on top already, made active': w=>{
        window(w, 'theirs', 200);
        window(w, 'mine', 10);
        w.call('SetActiveWindow', [held('theirs')]);
        // On top of it, and not active: SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE
        w.call('SetWindowPos', [held('mine'), 0, 0, 0, 0, 0, 0x13]);
        for (const next of ['mine', 'theirs'])
        {
            thrice(w, 'GetActiveWindow');
            w.call('SetActiveWindow', [held(next)]);
        }
        thrice(w, 'GetActiveWindow');
    },
    'the focus, in a window of another thread, and its input attached': w=>{
        window(w, 'mine', 10);
        for (const name of ['theirsStand', 'theyEnd'])
        {
            w.call('CreateEventA', [0, 0, 0, 0]);
            w.keep(name);
        }
        w.call('SetFocus', [held('mine')]);
        thrice(w, 'GetFocus');
        thrice(w, 'GetActiveWindow');
        w.call('CreateThread', [0, 0, at('another'), 0, 0, at('thread')]);
        w.call('WaitForSingleObject', [held('theirsStand'), INFINITE]);
        thrice(w, 'GetFocus');
        thrice(w, 'GetActiveWindow');
        w.call('GetCurrentThreadId');
        w.keep('self');
        for (const attach of [1, 0])
        {
            w.call('AttachThreadInput', [held('self'), held('thread'), attach]);
            w.fold();
            thrice(w, 'GetFocus');
            thrice(w, 'GetActiveWindow');
        }
        w.call('SetFocus', [held('mine')]);
        thrice(w, 'GetFocus');
        w.call('SetEvent', [held('theyEnd')]);
    },
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [what, body] of Object.entries(CORNERS))
    {
        test(`${what} is seen by the guest's answers too at ${bits} bits`, { timeout: 60_000 },
            async()=>{
                const executable = widthProgram(bits, {
                    imports: { 'USER32.dll': ['GetWindowRect', 'GetClientRect', 'GetFocus',
                        'GetActiveWindow', 'CreateWindowExA', 'CreateMenu', 'AppendMenuA',
                        'SetMenu', 'DrawMenuBar', 'SetFocus', 'GetDesktopWindow',
                        'ChangeDisplaySettingsA', 'AttachThreadInput', 'SetActiveWindow',
                        'SetWindowPos'],
                    'KERNEL32.dll': ['CreateThread', 'CreateEventA', 'SetEvent',
                        'WaitForSingleObject', 'GetCurrentThreadId', 'ExitProcess'] },
                    data: { mine: 8, theirs: 8, bar: 8, mode: MODE_BYTES, theirsStand: 8,
                        theyEnd: 8, thread: 8, self: 8 }, text: { name: 'STATIC' },
                    routines: { another: { args: 1, body: w=>{
                        window(w, 'theirs', 200);
                        w.call('SetFocus', [held('theirs')]);
                        w.call('SetEvent', [held('theirsStand')]);
                        w.call('WaitForSingleObject', [held('theyEnd'), INFINITE]);
                    } } },
                }, w=>{
                    body(w);
                    w.exit();
                });
                const inGuest = await runProgram(executable, CROSSED);
                const inHost = await runProgram(executable, CROSSED, IN_HOST);
                assert.equal(inGuest.code, inHost.code);
            });
    }
}

/** A window of its own that takes the foreground, and its end. */
const taker = widthProgram(32, {
    imports: { 'USER32.dll': ['CreateWindowExA', 'SetForegroundWindow'],
        'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
    data: { theirs: 8 }, text: { name: 'STATIC' },
}, w=>{
    window(w, 'theirs', 200);
    w.call('SetForegroundWindow', [held('theirs')]);
    w.call('Sleep', [INFINITE]);
});

test('a program that another took the foreground from is told that no window of its is active',
    { timeout: 60_000 }, async()=>{
        const executable = widthProgram(32, {
            imports: { 'USER32.dll': ['CreateWindowExA', 'GetActiveWindow', 'GetFocus', 'SetFocus',
                'PeekMessageA'],
            'KERNEL32.dll': ['CreateProcessA', 'TerminateProcess', 'WaitForSingleObject',
                'ExitProcess'] },
            data: { mine: 8, startup: 68, started: 16, message: 64 },
            text: { name: 'STATIC', path: 'C:\\App\\taker.exe' },
        }, w=>{
            window(w, 'mine', 10);
            w.call('SetFocus', [held('mine')]);
            thrice(w, 'GetActiveWindow');
            thrice(w, 'GetFocus');
            w.store('startup', 0, 68);
            w.call('CreateProcessA', [at('path'), 0, 0, 0, 0, 0, 0, 0, at('startup'),
                at('started')]);
            for (const ask of ['GetActiveWindow', 'GetFocus'])
            {
                w.label(ask);
                w.call('PeekMessageA', [at('message'), 0, 0, 0, 1]);
                w.call(ask);
                w.test();
                w.jump('jnz', ask);
            }
            w.call('TerminateProcess', [held('started'), 0]);
            w.call('WaitForSingleObject', [held('started'), INFINITE]);
            w.call('ExitProcess', [1]);
        });
        const { code } = await runProgram(executable, CROSSED, { concurrency: 2,
            imagePath: 'C:\\App\\mine.exe',
            files: [{ path: 'C:\\App\\taker.exe', bytes: taker }] });
        assert.equal(code, 1);
    });

const READS = 4000;
/** The window is 100 by 100, its corner on the diagonal: a rectangle of two places shows. */
const SIDE = 100;

/** Two threads that ask where a window lies as the first moves it; exits 1, or 2 where one was told
 * of a place it never was at. @param {32 | 64} bits */
const mover = bits=>{
    const threads = [0, 1];
    return widthProgram(bits, {
        imports: { 'USER32.dll': ['CreateWindowExA', 'SetWindowPos', 'GetWindowRect'],
            'KERNEL32.dll': ['CreateThread', 'ExitProcess'] },
        data: { window: 8, ...Object.fromEntries(threads.flatMap(i=>
            [[`rect${i}`, 16], [`reads${i}`, 4], [`edge${i}`, 4], [`far${i}`, 4], [`low${i}`, 4],
                [`thread${i}`, 8]])) },
        text: { name: 'STATIC' },
        routines: Object.fromEntries(threads.map(i=>[`reads${i}At`, { args: 1, body: w=>{
            // A frame of its own: lea rbp, [rsp+96] / sub esp, 16; mov ebp, esp
            w.put(...w.long ? [0x48, 0x8d, 0x6c, 0x24, 0x60] : [0x83, 0xec, 0x10, 0x89, 0xe5]);
            w.label('again');
            w.call('GetWindowRect', [held('window'), at(FRAME)]);
            w.copy(FRAME, 0, `edge${i}`);
            w.copy(FRAME, 4, `low${i}`);
            w.copy(FRAME, 12, `far${i}`);
            w.compareWords(`edge${i}`, `low${i}`);
            w.jump('jnz', 'torn');
            w.add(`edge${i}`, SIDE);
            w.compareWords(`edge${i}`, `far${i}`);
            w.jump('jnz', 'torn');
            w.add(`reads${i}`, 1);
            w.compare(`reads${i}`, 0, READS);
            w.jump('jnz', 'again');
            w.jump('jmp', 'done');
            w.label('torn');
            w.call('ExitProcess', [2]);
            w.label('done');
            w.put(...w.long ? [] : [0x83, 0xc4, 0x10]); // add esp, 16
        } }])),
    }, w=>{
        w.call('CreateWindowExA', [0, at('name'), at('name'), WS_POPUP | WS_VISIBLE, 0, 0, SIDE,
            SIDE, 0, 0, 0, 0]);
        w.keep('window');
        for (const i of threads)
        {
            w.call('CreateThread', [0, 0, at(`reads${i}At`), 0, 0, 0]);
            w.keep(`thread${i}`);
        }
        w.label('move');
        for (const place of [200, 0, 37])
        {
            w.call('SetWindowPos', [held('window'), 0, place, place, 0, 0, 0x15]);
            for (let ask = 0; ask < 20; ask++)
            {
                w.call('GetWindowRect', [held('window'), at(FRAME)]);
            }
        }
        for (const i of threads)
        {
            w.compare(`reads${i}`, 0, READS);
            w.jump('jnz', 'move');
        }
        w.call('ExitProcess', [1]);
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`threads told of a window another moves are told of one place at a time at ${bits} bits`,
        { timeout: 240_000 }, async()=>{
            for (const cores of [1, 2, 3])
            {
                const { code, calls } = await runProgram(mover(bits), CROSSED, { cpu: { cores } });
                assert.equal(code, 1, `${cores} executors`);
                assert.ok(calls > 0 && calls < READS, `${cores} executors: ${calls} crossed`);
            }
        });
}
