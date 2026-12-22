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

/** Where the program keeps its structures: known, so that one can point at another. */
const AT = 0x20000000;
const [TEXT, OUT, COUNT] = [0x800, 0x900, 0xa00];

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    const wide = bits === 64;
    /** @param {number} narrow @param {number} far */
    const at = (narrow, far)=>(wide ? far : narrow);
    test(`user32 takes and answers a ${bits}-bit program's structures`, { timeout: 60000 },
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
                ...Object.entries(given).map(([place, value])=>({ poke: 'm', at: Number(place),
                    value })),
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
