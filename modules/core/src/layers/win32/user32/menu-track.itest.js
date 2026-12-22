/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Menus a person chooses from, in a program of each width: TrackPopupMenu and a press on a
 * window's bar, answered by the mouse and the keys where the page's go in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */
/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Operand} Operand */

const [MF_GRAYED, MF_POPUP, MF_SEPARATOR, TPM_RETURNCMD] = [0x1, 0x10, 0x800, 0x100];
const [WM_CANCELMODE, WM_CHAR] = [0x1f, 0x102];
const [WM_COMMAND, WM_NCLBUTTONDOWN, HTMENU, PM_REMOVE] = [0x111, 0xa1, 5, 1];
const [OPEN, GRAY, DEEP] = [11, 12, 21];
/** The rows of the popup: Open, Gray, a separator and More, by the middle of each. */
const ROWS = Object.freeze({ open: 12, gray: 30, more: 56 });

for (const [bits, AT] of /** @type {[32 | 64, number][]} */ ([[32, 0x2000_0000],
    [64, 0x1_2000_0000]]))
{
    const WPARAM = bits === 64 ? 16 : 8;
    test(`a person chooses from a ${bits}-bit program's menus`, { timeout: 120000 }, async t=>{
        const user = (/** @type {string} */ call, /** @type {Operand[]} */ args,
            into = 'status')=>/** @type {Step} */ ({ call, dll: 'USER32.dll', into, with: args });
        const [w, popup, sub, bar] = ['w', 'popup', 'sub', 'bar'].map(of=>({ of }));
        /** @type {Step[]} */
        const steps = [
            { call: 'VirtualAlloc', into: 'm', with: [AT, 0x1000, 0x3000, 4] },
            user('CreatePopupMenu', [], 'sub'), user('CreatePopupMenu', [], 'popup'),
            user('CreateMenu', [], 'bar'),
            user('AppendMenuA', [sub, 0, DEEP, { text: 'Deep' }]),
            user('AppendMenuA', [popup, 0, OPEN, { text: '&Open' }]),
            user('AppendMenuA', [popup, MF_GRAYED, GRAY, { text: '&Gray' }]),
            user('AppendMenuA', [popup, MF_SEPARATOR, 0, 0]),
            user('AppendMenuA', [popup, MF_POPUP, sub, { text: '&More' }]),
            user('AppendMenuA', [bar, MF_POPUP, popup, { text: '&File' }]),
            user('CreateWindowExA', [0, { text: 'STATIC' }, 0, 0x90c00000, 50, 50, 300, 200, 0, 0,
                0, 0], 'w'),
        ];
        /** @type {[string, number[]][]} */
        const expected = [];
        /** @type {((hands: any) => Promise<any>)[]} */
        const people = [];
        /** @param {string} what @param {number} answer @param {(hands: any) => Promise<any>} person */
        const tracked = (what, answer, person)=>{
            steps.push(user('TrackPopupMenu', [popup, TPM_RETURNCMD, 100, 120, 0, w, 0]),
                { note: 'status' });
            expected.push([what, [answer]]);
            people.push(person);
        };
        tracked('a click', OPEN, ({ click })=>click(ROWS.open));
        tracked('the arrows, past what is gray and the separator, into a submenu', DEEP,
            ({ keys })=>keys('ArrowUp', 'ArrowRight', 'Enter'));
        tracked('letters', DEEP, ({ keys })=>keys('KeyM', 'Enter'));
        tracked('Escape', 0, ({ keys })=>keys('Escape'));
        tracked('a gray item, then a press outside', 0, async({ click, outside })=>{
            await click(ROWS.gray);
            await outside();
        });
        tracked('a submenu by the mouse', DEEP, async({ click, second })=>{
            await click(ROWS.more);
            await second(12);
        });
        // The command goes to the owner, posted.
        const taken = ()=>steps.push(user('PeekMessageA', [{ of: 'm' }, w, WM_COMMAND, WM_COMMAND,
            PM_REMOVE]), { note: 'status' }, { peek: 'm', at: WPARAM });
        steps.push(user('TrackPopupMenu', [popup, 0, 100, 120, 0, w, 0]), { note: 'status' });
        taken();
        expected.push(['posted', [1, 1, OPEN]]);
        people.push(({ keys })=>keys('KeyO'));
        steps.push(user('SetMenu', [w, bar]), user('SendMessageA', [w, WM_NCLBUTTONDOWN, HTMENU,
            80 << 16 | 60]));
        taken();
        expected.push(['from the bar', [1, OPEN]]);
        people.push(({ click })=>click(ROWS.open));

        tracked('Escape, the last key', 0, ({ keys })=>keys('Escape'));
        // A key the menu took leaves no character behind for the program to type.
        steps.push(user('PeekMessageA', [{ of: 'm' }, 0, WM_CHAR, WM_CHAR, PM_REMOVE]),
            { note: 'status' });
        expected.push(['a character left', [0]]);

        // A submenu destroyed is still the item's that holds it, and opens from there.
        steps.push(user('DestroyMenu', [sub]), { note: 'status' }, user('IsMenu', [sub]),
            { note: 'status' });
        expected.push(['destroyed', [1, 0]]);
        tracked('a submenu since destroyed', DEEP, ({ keys })=>keys('KeyM', 'Enter'));

        // WM_CANCELMODE to its owner ends it, unchosen; one with nothing in it is not shown.
        for (const [flags, answer] of [[TPM_RETURNCMD, 0], [0, 1]])
        {
            steps.push(user('PostMessageA', [w, WM_CANCELMODE, 0, 0]),
                user('TrackPopupMenu', [popup, flags, 100, 120, 0, w, 0]), { note: 'status' });
            expected.push([`cancelled, by ${flags}`, [answer]]);
        }
        steps.push(user('CreatePopupMenu', [], 'sub'),
            user('TrackPopupMenu', [sub, 0, 100, 120, 0, w, 0]), { note: 'status' });
        expected.push(['an empty one', [0]]);

        const app = await createApp({ ...bits === 64 ? { machine: 'amd64' } : {}, windows: 'win10',
            unattended: false, screen: { width: 800, height: 600, bitsPerPixel: 32 },
            executable: programOf(bits, steps) });
        t.after(()=>app.dispose());
        let over = false;
        const wait = ()=>new Promise(resolve=>{
            setTimeout(resolve, 20);
        });
        const popups = ()=>/** @type {any[]} */ (app.debug.windows())
            .filter(each=>each.className === '#32768' && each.visible);
        /** The popups, once `settled`, before the program ends. @param {() => boolean} settled */
        const until = async settled=>{
            while (!settled())
            {
                assert.ok(!over, 'the program ended first');
                await wait();
            }
            return popups();
        };
        /** @param {string} hwnd */
        const gone = hwnd=>until(()=>over || !popups().some(each=>each.hwnd === hwnd));
        /** @param {number} x @param {number} y */
        const press = async(x, y)=>{
            app.input.send({ kind: 'pointerMove', x, y, dx: 1, dy: 1 });
            for (const down of [true, false])
            {
                app.input.send({ kind: 'pointerButton', button: 'left', down });
            }
            await wait();
        };
        const running = app.run({ timeoutMs: 100000 }).finally(()=>{
            over = true;
        });
        for (const person of people)
        {
            const [{ rect, hwnd }] = await until(()=>popups().length === 1);
            await person({
                click: (/** @type {number} */ y)=>press(rect.left + 20, rect.top + y),
                outside: ()=>press(700, 500),
                second: async(/** @type {number} */ y)=>{
                    const beside = (await until(()=>popups().length === 2))
                        .find(each=>each.rect.left !== rect.left);
                    await press(beside.rect.left + 20, beside.rect.top + y);
                },
                keys: async(/** @type {string[]} */ ...codes)=>{
                    for (const code of codes)
                    {
                        app.input.send({ kind: 'key', code, down: true });
                        app.input.send({ kind: 'key', code, down: false });
                        await wait();
                    }
                },
            });
            // Its window goes before the next one's comes: a handle is not used again at once.
            await gone(hwnd);
        }
        assert.equal(await running, 0);
        const words = wordsOf(await app.files.read(JOURNAL)) ?? [];
        assert.deepEqual(expected.map(([what, answers])=>[what, answers.map(()=>words.shift())]),
            expected);
    });
}
