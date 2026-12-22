/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * user32's calls that take a structure with a pointer in it, made by a program of each width
 * with the structure as its compiler lays it out: a call that knows one layout alone refuses
 * the other by its size, or reads and answers beside its fields.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */
/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Operand} Operand */

const [TEXT, OUT, COUNT] = [0x800, 0x900, 0xa00];

// A program's width, and where it keeps its structures: known, so one can point at another.
for (const [bits, AT] of /** @type {[32 | 64, number][]} */ ([[32, 0x2000_0000],
    [64, 0x2000_0000], [64, 0x1_2000_0000]]))
{
    const wide = bits === 64;
    /** @param {number} narrow @param {number} far */
    const at = (narrow, far)=>(wide ? far : narrow);
    test(`user32 takes a ${bits}-bit program's structures at 0x${AT.toString(16)}, and answers`,
        { timeout: 60000 },
        async t=>{
            /** @type {[string, (number | string)[]][]} */
            const expected = [];
            /** @type {Step[]} */
            const steps = [];
            /**
             * A structure's words, a call that takes it, its answer and the words it left.
             *
             * @param {string} call @param {Record<number, number>} given  by offset, from AT
             * @param {Operand[]} args @param {number | string} answer
             * @param {[number, number | string][]} [left]
             */
            const user = (call, given, args, answer, left = [])=>{
                steps.push(...Array.from({ length: 24 }, (_, word)=>({ poke: 'm', at: word * 4,
                    value: 0 })),
                ...Object.entries(given).flatMap(([place, value])=>[
                    { poke: 'm', at: Number(place), value: value % 2 ** 32 },
                    ...value >= 2 ** 32 ? [{ poke: 'm', at: Number(place) + 4,
                        value: Math.floor(value / 2 ** 32) }] : []]),
                { call, dll: 'USER32.dll', into: 'status', with: args }, { note: 'status' },
                ...left.map(([place])=>({ peek: 'm', at: place })));
                expected.push([call, [answer, ...left.map(([, value])=>value)]]);
            };
            steps.push({ call: 'VirtualAlloc', into: 'm', with: [AT, 0x1000, 0x3000, 4] },
                ...['w', 'menu', 'keys'].map(into=>/** @type {Step} */ ({ call: 'CreateEventA',
                    into, with: [0, 0, 0, 0] })),
                { call: 'CreateWindowExA', dll: 'USER32.dll', into: 'w', with: [0,
                    { text: 'STATIC' }, 0, 0x80000000, 0, 0, 60, 40, 0, 0, 0, 0] },
                { call: 'CreateMenu', dll: 'USER32.dll', into: 'menu', with: [] },
                { poke: 'm', at: TEXT, value: 0x656c6946 }, { poke: 'm', at: TEXT + 4, value: 0 });
            const [w, menu] = [{ of: 'w' }, { of: 'menu' }];
            // MENUITEMINFO: MIIM_ID | MIIM_DATA | MIIM_STRING, wID, dwItemData, dwTypeData, cch.
            user('InsertMenuItemA', { 0: at(48, 80), 4: 0x62, 16: 7, [at(32, 48)]: 0x1234,
                [at(36, 56)]: AT + TEXT }, [menu, 0, 1, AT], 1);
            user('GetMenuItemInfoA', { 0: at(48, 80), 4: 0x62, [at(36, 56)]: AT + OUT,
                [at(40, 64)]: 20 }, [menu, 0, 1, AT], 1, [[16, 7], [at(32, 48), 0x1234],
                [at(40, 64), 4], [OUT, 0x656c6946]]);
            user('SetMenu', {}, [w, menu], 1);
            // MENUBARINFO of OBJID_MENU: hMenu.
            user('GetMenuBarInfo', { 0: at(32, 48) }, [w, 0xfffffffd, 0, AT], 1,
                [[at(20, 24), 'any']]);
            // TME_QUERY with nothing tracked.
            user('TrackMouseEvent', { 0: at(16, 24), 4: 0x40000000 }, [AT], 1, [[4, 0]]);
            user('GetCursorInfo', { 0: at(20, 24), [at(20, 24)]: 0xeeeeeeee }, [AT], 1,
                [[at(20, 24), 0xeeeeeeee]]);
            // SPI_GETHIGHCONTRAST: its flags and a scheme's name.
            user('SystemParametersInfoA', { 0: at(12, 16) }, [0x42, at(12, 16), AT, 0], 1,
                [[4, 0x7e], [8, 'any']]);
            // FLASHWINFO: no window, FLASHW_STOP; a size it does not know is error 87.
            steps.push({ call: 'SetLastError', with: [0] });
            user('FlashWindowEx', { 0: at(20, 32), 8: 0 }, [AT], 0);
            steps.push({ call: 'GetLastError', into: 'status', with: [] }, { note: 'status' });
            expected.push(['FlashWindowEx of no window', [1400]]);
            // RAWINPUTDEVICE: the generic page's mouse. RAWINPUTDEVICELIST: hDevice, dwType.
            user('RegisterRawInputDevices', { 0: 0x00020001 }, [AT, 1, at(12, 16)], 1);
            user('GetRegisteredRawInputDevices', { [COUNT]: 0 }, [0, AT + COUNT, at(12, 16)], 0,
                [[COUNT, 1]]);
            user('GetRawInputDeviceList', { [COUNT]: 2 }, [AT + OUT, AT + COUNT, at(8, 16)], 2,
                [[OUT + at(4, 8), 0], [OUT + at(8, 16), 'any'], [OUT + at(12, 24), 1]]);
            user('GetRawInputBuffer', { [COUNT]: 0 }, [0, AT + COUNT, at(16, 24)], 0, [[COUNT, 0]]);
            // An ACCEL: FVIRTKEY, 'A', 5; the MSG of its key pressed.
            steps.push({ poke: 'm', at: OUT, value: 0x00410001 },
                { poke: 'm', at: OUT + 4, value: 5 },
                { call: 'CreateAcceleratorTableA', dll: 'USER32.dll', into: 'keys',
                    with: [AT + OUT, 1] });
            user('TranslateAcceleratorA', { [at(4, 8)]: 0x100, [at(8, 16)]: 0x41 },
                [w, { of: 'keys' }, AT], 1);
            // A control's messages, and what DefWindowProc does with a window's.
            const [WS_POPUP, LBS_MULTIPLESEL, ES_MULTILINE] = [0x80000000, 8, 4];
            const made = /** @type {[string, string, number][]} */ ([['list', 'LISTBOX',
                WS_POPUP | LBS_MULTIPLESEL], ['edit', 'EDIT', WS_POPUP | ES_MULTILINE],
            ['combo', 'COMBOBOX', WS_POPUP | 3], ['bar', 'SCROLLBAR', WS_POPUP]]);
            for (const [name, className, style] of made)
            {
                steps.push({ call: 'CreateEventA', into: name, with: [0, 0, 0, 0] },
                    { call: 'CreateWindowExA', dll: 'USER32.dll', into: name, with: [0,
                        { text: className }, 0, style >>> 0, 10, 20, 100, 50, 0, 0, 0, 0] });
            }
            /** @param {string} name @param {number} message @param {number} wParam */
            const to = (name, message, wParam, given = {}, answer = /** @type {number | string} */ (
                1), left = /** @type {[number, number | string][]} */ ([]))=>
                user('SendMessageA', given, [{ of: name }, message, wParam, AT], answer, left);
            const [LB_ADDSTRING, LB_SETSEL, LB_GETSELITEMS, LB_GETITEMRECT] = [0x180, 0x185, 0x191,
                0x198];
            for (const row of [0, 1])
            {
                to('list', LB_ADDSTRING, 0, { 0: 0x656c6946 }, row);
            }
            user('SendMessageA', {}, [{ of: 'list' }, LB_SETSEL, 1, 1], 0);
            to('list', LB_GETSELITEMS, 4, { 0: 0xee }, 1, [[0, 1]]);
            to('list', LB_GETITEMRECT, 1, {}, 'any', [[0, 0], [4, 'any'], [12, 'any']]);
            const [EM_GETRECT, EM_SETRECT] = [0xb2, 0xb3];
            to('edit', EM_SETRECT, 0, { 0: 5, 4: 6, 8: 170, 12: 90 }, 0);
            to('edit', EM_GETRECT, 0, {}, 0, [[0, 5], [4, 6], [8, 170], [12, 90]]);
            // COMBOBOXINFO: rcItem, rcButton, stateButton at 36, hwndCombo at 40.
            to('combo', 0x152, 0, {}, 1, [[0, 10], [4, 20], [8, 110]]);
            to('combo', 0x164, 0, { 0: at(52, 64) }, 1, [[at(40, 40), 'any']]);
            // SCROLLINFO of 28: SIF_ALL.
            to('bar', 0xe9, 0, { 0: 28, 4: 0x17, 8: 1, 12: 50, 16: 5, 20: 9 }, 9);
            to('bar', 0xea, 0, { 0: 28, 4: 0x17 }, 1, [[8, 1], [12, 50], [16, 5], [20, 9]]);
            // An item's data is the program's word: its high dword is there too.
            const DATA = wide ? 0x1_2345_6789 : 0x2345_6789;
            user('SendMessageA', {}, [{ of: 'list' }, 0x19a, 0, DATA], 1);
            user('SendMessageA', {}, [{ of: 'list' }, 0x199, 0, 0], 0x2345_6789);
            steps.push({ call: 'RtlMoveMemory', with: [AT, { to: 'v:status' }, wide ? 8 : 4] },
                { peek: 'm', at: 4 });
            expected.push(['LB_GETITEMDATA, its high dword', [wide ? 1 : 0]]);
            // DefWindowProc takes its LPARAM as a dword still, so past 4 GiB it is not asked.
            if (AT < 2 ** 32)
            {
                // WM_NCCALCSIZE of a bare RECT and of NCCALCSIZE_PARAMS: a caption, an edge.
                steps.push({ call: 'CreateWindowExA', dll: 'USER32.dll', into: 'w', with: [0,
                    { text: 'STATIC' }, 0, 0x80c00000, 0, 0, 200, 100, 0, 0, 0, 0] });
                const rect = { 0: 0, 4: 0, 8: 200, 12: 100 };
                for (const wParam of [0, 1])
                {
                    user('DefWindowProcA', rect, [w, 0x83, wParam, AT], 0,
                        [[0, 'any'], [4, 'any'], [8, 'any']]);
                }
                // WINDOWPOS: SWP_NOMOVE | SWP_NOSIZE tells of neither.
                user('DefWindowProcA', { [at(24, 32)]: 3 }, [w, 0x47, 0, AT], 0, [[at(24, 32), 3]]);
            }
            const app = await createApp({ ...wide ? { machine: 'amd64' } : {}, windows: 'win10',
                executable: programOf(bits, steps) });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40000 }), 0);
            const words = wordsOf(await app.files.read(JOURNAL)) ?? [];
            assert.deepEqual(expected.map(([call, answers])=>[call, answers.map(answer=>{
                const word = words.shift();
                return answer === 'any' && word !== 0 ? 'any' : word;
            })]), expected);
        });
}
