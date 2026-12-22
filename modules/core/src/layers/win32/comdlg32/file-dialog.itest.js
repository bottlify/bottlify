/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetOpenFileName and GetSaveFileName asked by a program of each width and answered by a
 * person: the keys and the mouse go in where the page's go, and what the program is given is
 * what it finds in its own structure.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */

const [OFN_CREATEPROMPT, OFN_OVERWRITEPROMPT, OFN_FILEMUSTEXIST, OFN_HIDEREADONLY,
    OFN_ALLOWMULTISELECT, OFN_EXPLORER] = [0x2000, 0x2, 0x1000, 0x4, 0x200, 0x80000];
const [FNERR_BUFFERTOOSMALL, CDERR_STRUCTSIZE] = [0x3003, 1];
/** Where the program keeps its structure, its file buffer, its filters and its other strings. */
const [NAME, FILTER, FOLDER, EXTENSION, TITLE] = [0x1000, 0x2000, 0x2100, 0x2200, 0x2300];

const KEYS = /** @type {Record<string, string>} */ ({ '.': 'Period', '\\': 'Backslash',
    '\n': 'Enter', '\x1b': 'Escape', '\t': 'Tab' });

for (const [bits, AT] of /** @type {[32 | 64, number][]} */ ([[32, 0x2000_0000],
    [64, 0x1_2000_0000]]))
{
    const wide = bits === 64;
    /** The fields' offsets, as the compiler of that width lays them out. */
    const at = wide ? { filter: 24, index: 44, file: 48, room: 56, folder: 80, title: 88, flags: 96,
        offset: 100, extension: 104, SIZE: 152, OLD: 136 }
        : { filter: 12, index: 24, file: 28, room: 32, folder: 44, title: 48, flags: 52,
            offset: 56, extension: 60, SIZE: 88, OLD: 76 };

    test(`a person answers a ${bits}-bit program's file dialogs`, { timeout: 240000 }, async t=>{
        /** @type {Step[]} */
        const steps = [{ call: 'VirtualAlloc', into: 'm', with: [AT, 0x4000, 0x3000, 4] }];
        /** @type {[string, (number | string)[]][]} */
        const expected = [];
        /** What the person does at each dialog in turn. @type {((hands: any) => Promise<void>)[]} */
        const people = [];
        /** @param {number} place @param {number} value */
        const poke = (place, value)=>steps.push({ poke: 'm', at: place, value: value % 2 ** 32 },
            ...wide && value >= 2 ** 32 ? [({ poke: 'm', at: place + 4,
                value: Math.floor(value / 2 ** 32) })] : []);
        /**
         * A string of the program's, in the encoding of the call.
         *
         * @param {string} call @param {number} place @param {string} text
         */
        const string = (call, place, text)=>steps.push(call.endsWith('W')
            ? { call: 'MultiByteToWideChar', with: [0, 0, { text }, -1, AT + place, 260] }
            : { call: 'lstrcpyA', with: [AT + place, { text }] });
        /**
         * One dialog: what the structure says, what the person does, and then the answer, the
         * extended error, the file the name buffer opens and the fields left.
         *
         * @param {string} call
         * @param {{ name?: string, room?: number, flags?: number, size?: number }} asked
         * @param {((hands: any) => Promise<void>) | null} person
         * @param {(number | string)[]} answers  The answer and the error, then nFilterIndex and
         *     the words nFileOffset and nFileExtension.
         */
        const dialog = (call, { name = '', room = 260, flags = 0, size = at.SIZE }, person,
            answers)=>
        {
            const unit = call.endsWith('W') ? 2 : 1;
            steps.push({ call: 'RtlZeroMemory', with: [AT, 0x3000] });
            poke(0, size);
            for (const [place, value] of [[at.file, NAME], [at.filter, FILTER],
                [at.folder, FOLDER], [at.title, TITLE], [at.extension, EXTENSION]])
            {
                poke(place, AT + value);
            }
            poke(at.room, room);
            poke(at.index, 1);
            poke(at.flags, flags);
            let place = FILTER;
            for (const text of ['Keys', '*.ppk', 'All', '*.*'])
            {
                string(call, place, text);
                place += (text.length + 1) * unit;
            }
            string(call, NAME, name);
            string(call, FOLDER, 'C:\\Work');
            string(call, EXTENSION, 'ppk');
            string(call, TITLE, `Dialog ${people.length}`);
            steps.push({ call, dll: 'COMDLG32.dll', into: 'status', with: [AT] },
                { note: 'status' },
                { call: 'CommDlgExtendedError', dll: 'COMDLG32.dll', into: 'status', with: [] },
                { note: 'status' }, { peek: 'm', at: at.index }, { peek: 'm', at: at.offset });
            expected.push([`${expected.length} ${call}`, answers]);
            if (person)
            {
                people.push(person);
            }
        };
        /** Makes a file of the name the last dialog gave. @param {'A' | 'W'} spelling */
        const make = spelling=>steps.push({ call: `CreateFile${spelling}`, into: 'status',
            with: [AT + NAME, 0x40000000, 0, 0, 1, 0, 0] }, { call: 'CloseHandle',
            with: [{ of: 'status' }] });
        /** nFileOffset and nFileExtension. @param {number} offset @param {number} extension */
        const words = (offset, extension)=>offset + extension * 0x10000;

        dialog('GetSaveFileNameW', {}, ({ type })=>type('key\n'), [1, 0, 1, words(8, 12)]);
        make('W');
        // Into a folder by its name.
        dialog('GetSaveFileNameA', {}, ({ type })=>type('sub\nx.y\n'),
            [1, 0, 1, words(12, 14)]);
        make('A');
        // By the mouse: the folder, the first row, and the one file in it.
        dialog('GetOpenFileNameW', { flags: OFN_HIDEREADONLY }, async({ twice })=>{
            await twice(0);
            await twice(0);
        }, [1, 0, 1, words(12, 15)]);
        // The name that is not there is refused, the box dismissed, and another picked. After a
        // box the mouse is used: a key goes where the focus is as it comes, which may be nowhere.
        dialog('GetOpenFileNameA', { flags: OFN_FILEMUSTEXIST },
            async({ type, box, click, named })=>{
                await type('none\n');
                await box('File not found');
                await click(2);
                await named('old.ppk');
                await type('\n');
            }, [1, 0, 1, words(8, 12)]);
        // A file that is there is asked about; No leaves the dialog up.
        dialog('GetSaveFileNameW', { name: 'old.ppk', flags: OFN_OVERWRITEPROMPT },
            async({ type, box, button })=>{
                await type('\n');
                await box('already exists', '\t\n');
                await button('Cancel');
            }, [0, 0, 1, 0]);
        // The rows: sub, key.ppk made above, old.ppk, older.ppk.
        dialog('GetOpenFileNameW', { flags: OFN_ALLOWMULTISELECT | OFN_EXPLORER },
            async({ click, type })=>{
                await click(2);
                await click(3, 'ControlLeft');
                await type('\n');
            }, [1, 0, 1, words(8, 0)]);
        dialog('GetOpenFileNameA', { room: 8 }, ({ type })=>type('old\n'),
            [0, FNERR_BUFFERTOOSMALL, 1, 0]);
        dialog('GetOpenFileNameA', { size: at.OLD, flags: OFN_CREATEPROMPT },
            ({ type })=>type('\x1b'), [0, 0, 1, 0]);
        dialog('GetOpenFileNameW', { size: at.OLD - 4 }, null, [0, CDERR_STRUCTSIZE, 1, 0]);

        const bytes = new Uint8Array(3);
        const app = await createApp({ ...wide ? { machine: 'amd64' } : {}, windows: 'win10',
            unattended: false, screen: { width: 800, height: 600, bitsPerPixel: 32 },
            executable: programOf(bits, steps), files: ['C:\\Work\\old.ppk',
                'C:\\Work\\older.ppk', 'C:\\Work\\sub\\in.ppk'].map(path=>({ path, bytes })) });
        t.after(()=>app.dispose());
        const wait = ()=>new Promise(resolve=>{
            setTimeout(resolve, 20);
        });
        let over = false;
        const windows = ()=>/** @type {any[]} */ (app.debug.windows()).filter(each=>each.visible);
        /** The first window a test is met by, once there is one. @param {(w: any) => boolean} is */
        const seen = async is=>{
            for (;;)
            {
                const found = windows().find(is);
                if (found || over)
                {
                    return found ?? assert.fail('the program ended first');
                }
                await wait();
            }
        };
        /** @param {string} code @param {boolean} down */
        const key = (code, down)=>app.input.send({ kind: 'key', code, down });
        /** @param {string} text */
        const type = async text=>{
            for (const unit of text)
            {
                const code = KEYS[unit] ?? `Key${unit.toUpperCase()}`;
                key(code, true);
                key(code, false);
                await wait();
            }
        };
        /** Presses on a row of the list. @param {number} row @param {number} times */
        const press = async(row, times)=>{
            const { client } = await seen(each=>each.className === 'SysListView32');
            await pressAt({ x: client.left + 20, y: client.top + 24 + row * 18 + 9 }, times);
        };
        /** @param {{ x: number, y: number }} point @param {number} times */
        const pressAt = async(point, times)=>{
            app.input.send({ kind: 'pointerMove', ...point, dx: 1, dy: 1 });
            for (let time = 0; time < times; time++)
            {
                app.input.send({ kind: 'pointerButton', button: 'left', down: true });
                app.input.send({ kind: 'pointerButton', button: 'left', down: false });
            }
            await wait();
        };
        const running = app.run({ timeoutMs: 200000 }).finally(()=>{
            over = true;
        });
        for (const [index, person] of people.entries())
        {
            await seen(each=>each.title === `Dialog ${index}` && !each.child);
            await seen(each=>each.className === 'Edit');
            await person({ type,
                /** @param {number} row @param {string} [held] */
                click: async(row, held)=>{
                    if (held)
                    {
                        key(held, true);
                    }
                    await press(row, 1);
                    if (held)
                    {
                        key(held, false);
                    }
                },
                twice: (/** @type {number} */ row)=>press(row, 2),
                button: async(/** @type {string} */ title)=>{
                    const { rect } = await seen(each=>each.className === 'Button'
                        && each.title === title);
                    await pressAt({ x: rect.left + 10, y: rect.top + 10 }, 1);
                },
                /** Waits for the name field to say so. */
                named: (/** @type {string} */ name)=>seen(each=>each.className === 'Edit'
                    && each.title === name),
                /** A message box that says so, and the keys that answer it. */
                box: async(/** @type {string} */ says, answer = '\n')=>{
                    /** @param {any} each */
                    const saying = each=>each.className === 'Static' && each.title.includes(says);
                    await seen(saying);
                    await type(answer);
                    while (windows().some(saying) || !windows().find(each=>
                        each.className === '#32770')?.enabled)
                    {
                        assert.ok(!over, 'the program ended first');
                        await wait();
                    }
                } });
        }
        assert.equal(await running, 0);
        const answers = wordsOf(await app.files.read(JOURNAL)) ?? [];
        assert.deepEqual(expected.map(([call, wanted])=>[call, wanted.map(()=>answers.shift())]),
            expected);
        for (const path of ['C:\\Work\\key.ppk', 'C:\\Work\\sub\\x.y'])
        {
            assert.notEqual(await app.files.read(path), null, path);
        }
    });
}
