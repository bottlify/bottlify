/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importRegEntries, parseRegFile } from './regfile.js';
import { parseRegedit, runRegedit } from './regedit.js';
import { parseReg, runReg } from './reg.js';
import { fakeContext } from './context.fixture.js';
import { createRegistryFunctions } from '../advapi32/functions.js';
import { HKEY_LOCAL_MACHINE, createHive } from '../advapi32/registry.js';
import { wow64Hive } from '../advapi32/wow64-registry.js';
import { guestOver } from '../common/guest.fixture.js';

/** @param {string} text */
const wide = text=>[...text].flatMap(char=>[char.charCodeAt(0) & 0xff, char.charCodeAt(0) >> 8]);

test('a version 5 file: keys made and removed, each kind of value, a value removed', ()=>{
    const read = parseRegFile([
        'Windows Registry Editor Version 5.00',
        '',
        '; a comment',
        '[HKEY_CURRENT_USER\\Software\\Vendor\\Game]',
        '"Name"="A \\"quoted\\" C:\\\\path"',
        '@="default"',
        '"Count"=dword:0000002a',
        '"Data"=hex:01,02,\\',
        '  ff',
        '"Path"=hex(2):25,00,00,00',
        '"Gone"=-',
        '[-HKEY_LOCAL_MACHINE\\SOFTWARE\\Old]',
        '[HKEY_NOWHERE\\X]',
        '"Skipped"="under no root"',
    ].join('\r\n'));
    assert.ok(!('error' in read));
    assert.deepEqual(read.entries.map(entry=>entry.kind === 'key'
        ? ['key', entry.root, entry.path, entry.remove]
        : ['value', entry.name, entry.type, entry.data && [...entry.data]]), [
        ['key', 0x80000001, 'Software\\Vendor\\Game', false],
        ['value', 'Name', 1, [...wide('A "quoted" C:\\path'), 0, 0]],
        ['value', '', 1, [...wide('default'), 0, 0]],
        ['value', 'Count', 4, [0x2a, 0, 0, 0]],
        ['value', 'Data', 3, [1, 2, 0xff]],
        ['value', 'Path', 2, [0x25, 0, 0, 0]],
        ['value', 'Gone', 0, null],
        ['key', 0x80000002, 'SOFTWARE\\Old', true],
    ]);
});

test('a REGEDIT4 file\'s string bytes are ANSI, stored as UTF-16; anything else is not one', ()=>{
    const read = parseRegFile('REGEDIT4\n[HKCU\\A]\n"E"=hex(2):25,41,25,00\n');
    assert.ok(!('error' in read));
    const [, value] = read.entries;
    assert.deepEqual(value.kind === 'value' && value.data && [...value.data],
        [...wide('%A%'), 0, 0]);
    assert.ok('error' in parseRegFile('[HKCU\\A]\n"x"="y"\n'), 'no version line');
});

/** What a REGEDIT4 file of one key sets, by name: the bytes as text, or a DWORD. */
const imported = (/** @type {string[]} */ ...lines)=>{
    const read = parseRegFile(['REGEDIT4', '[HKCU\\A]', ...lines].join('\n'));
    assert.ok(!('error' in read));
    return Object.fromEntries(read.entries.flatMap(entry=>(entry.kind !== 'value' ? []
        : [[entry.name, entry.data === null ? null
            : entry.type === 4 ? new DataView(entry.data.buffer).getUint32(0, true)
                : entry.type === 3 ? [...entry.data]
                    : String.fromCharCode(...new Uint16Array(entry.data.buffer))]])));
};

test('hex data go on past a comma and a backslash, blank lines and comments between', ()=>{
    // A line left blank cut "Line concatenation" at the ninth byte.
    const text = 'Line cat\0\0';
    assert.deepEqual(imported('"blank"=hex(7):4c,69,6e,65,20,\\', '', ' \t', '  63,61,74,00,00',
        '"comment"=hex(7):4c,69,6e,65,20,\\ ;one', '  ;two', '', '  63,61,\\;three',
        '  74,00,00', '"spaced"=hex(7):4c,69,6e,65,20,  \\', '63,61,74,00,00, ;end',
        '"first"=hex(7):\\', '  4c,69,6e,65,20,63,61,74,00,00'),
    { blank: text, comment: text, spaced: text, first: text });
    assert.deepEqual(imported('"short"=hex:01,02,', '  03', '"noted"=hex:01,02,;03', '"none"=hex:',
        '"last"=hex:01,\\'), { short: [1, 2], noted: [1, 2], none: [], last: [1] });
    assert.deepEqual(imported('"a"=hex(2):25,41', '"b"=hex(7):25,00', '"c"=hex(7):25,00,00',
        '"d"=hex(2):'), { a: '%A\0', b: '%\0', c: '%\0\0', d: '' }, 'ended by a null');
});

test('what no value is written as is skipped, and the next value read', ()=>{
    for (const bad of [['=hex:01,02\\', ',03'], ['=hex:01,0\\'], ['=hex:01,,02'], ['=hex:,01'],
        ['=hex:01,100'], ['=hex:01,\\#x'], ['=hex:01,\\', '#x'], ['=hex:01,\\', '\\'],
        ['=hex:01,\\', '[HKCU\\B]'], ['=hex:01,\\', '"y"="swallowed"'], ['=hex:01 #x'],
        ['=hex(100000000):01'], ['=dword:123456789'], ['=dword:'], ['=dword:1 2'], ['=dword:1#x'],
        ['="open'], ['="a"b"'], ['="a" #x'], ['="a\\0b"'], ['=-"a"'], ['=;"a"'], ['=']])
    {
        assert.deepEqual(imported(`"x"${bad[0]}`, ...bad.slice(1), '"z"="next"'), { z: 'next\0' },
            bad.join('|'));
    }
    assert.deepEqual(imported('"a"="v" ;x', '"b"=dword: 8;x', '"c"=- ;x', '#"d"="v"\\',
        '"e"="#;"', '[HKCU\\Open', ' \t@ = "v" '),
    { a: 'v\0', b: 8, c: null, e: '#;\0', '': 'v\0' });
});

test('REGEDIT alone is a Windows 3.1 file: a class and its text a line', ()=>{
    const read = parseRegFile(['REGEDIT', 'HKEY_CLASSES_ROOT\\.gam = Game.File',
        'HKEY_CLASSES_ROOT\\Game.File =  A game ', 'HKEY_CLASSES_ROOT\\Old  Text',
        ' HKEY_CLASSES_ROOT\\No = x', 'hkey_classes_root\\No = x'].join('\r\n'));
    assert.ok(!('error' in read));
    assert.deepEqual(read.entries.map(entry=>(entry.kind === 'key' ? [entry.root, entry.path]
        : String.fromCharCode(...new Uint16Array(/** @type {any} */ (entry.data).buffer)))), [
        [0x80000000, '.gam'], 'Game.File\0', [0x80000000, 'Game.File'], ' A game \0',
        [0x80000000, 'Old'], 'Text\0']);
    assert.deepEqual(parseRegFile('REGEDIT3\n[HKCU\\A]\n"x"="y"'), { entries: [] });
    for (const line of ['regedit4', '\nREGEDIT4', 'Windows Registry Editor Version 5'])
    {
        assert.ok('error' in parseRegFile(`${line}\n[HKCU\\A]\n`), line);
    }
});

test('an import writes in order, and a key that was never there is no error', async()=>{
    const read = parseRegFile('REGEDIT4\n[HKCU\\A]\n"x"=dword:1\n"y"=-\n[-HKCU\\B]\n');
    assert.ok(!('error' in read));
    /** @type {Map<number, Uint8Array>} */
    let written = new Map();
    const { context, calls, memory } = fakeContext('regedit', call=>{
        if (call.name === 'RegCreateKeyExW')
        {
            written.set(/** @type {number} */ (call.args?.[7]), Uint8Array.of(0x40, 0, 0, 0));
        }
        return call.name === 'RegDeleteValueW' || call.name === 'RegDeleteTreeW' ? 2 : 0;
    });
    written = memory;
    assert.equal(await importRegEntries(context, read.entries), 0);
    assert.deepEqual(calls.map(call=>call.name), ['RegCreateKeyExW', 'RegSetValueExW',
        'RegDeleteValueW', 'RegCloseKey', 'RegDeleteTreeW']);
    assert.equal(calls[0].args?.[1], 'L"A"');
});

test('a million bytes on one line, and two hundred thousand values', ()=>{
    // A line's bytes spread into a call ran out of stack, and lines taken off the front of
    // their list one at a time took the square of their number.
    const long = parseRegFile(`REGEDIT4\n[HKCU\\A]\n"x"=hex:${'01,'.repeat(999999)}02\n`);
    assert.ok(!('error' in long));
    assert.equal(/** @type {any} */ (long.entries[1]).data.length, 1000000);
    const many = parseRegFile(`REGEDIT4\n[HKCU\\A]\n${'"x"=dword:1\n'.repeat(200000)}`);
    assert.ok(!('error' in many));
    assert.equal(many.entries.length, 200001);
});

test('a key removed with a view goes with its subkeys from that view alone', async()=>{
    for (const [view, gone, kept] of /** @type {const} */ ([
        [0x200, 'SOFTWARE\\Wow6432Node\\Vendor', 'SOFTWARE\\Vendor'],
        [0x100, 'SOFTWARE\\Vendor', 'SOFTWARE\\Wow6432Node\\Vendor']]))
    {
        for (const width of /** @type {const} */ ([32, 64]))
        {
            const raw = createHive({ machine64: true });
            const machine = /** @type {any} */ (raw.root(HKEY_LOCAL_MACHINE));
            raw.create(machine, `${gone}\\Deep\\Deeper`);
            raw.create(machine, `${kept}\\Deep`);
            const bytes = new Uint8Array(0x20000);
            const guest = guestOver(bytes);
            let next = 0x10000;
            const block = (/** @type {number} */ size)=>{
                next += size + 15 & ~15;
                return next - (size + 15 & ~15);
            };
            const fns = /** @type {any} */ (createRegistryFunctions(/** @type {any} */ ({
                hive: wow64Hive(raw, width), guest })));
            const context = /** @type {any} */ ({ block,
                read: (/** @type {number} */ at, /** @type {number} */ size)=>
                    bytes.slice(at, at + size),
                wide: (/** @type {string} */ text)=>{
                    const at = block(text.length * 2 + 2);
                    guest.setText(at, text, true);
                    return at;
                },
                call: async(/** @type {string} */ _, /** @type {string} */ name,
                    /** @type {number[]} */ args)=>fns[name].handler(args) });
            const read = parseRegFile('REGEDIT4\n[-HKEY_LOCAL_MACHINE\\SOFTWARE\\Vendor]\n');
            assert.ok(!('error' in read));
            const said = `${width}-bit reg, view ${view.toString(16)}`;
            assert.equal(await importRegEntries(context, read.entries, view), 0, said);
            assert.equal(raw.open(machine, gone), null, said);
            assert.ok(raw.open(machine, `${kept}\\Deep`), said);
            assert.equal(await importRegEntries(context, read.entries, view), 0,
                'one that is not there is no error');
        }
    }
});

test('regedit /s imports quietly; without /s it asks and tells; no file is not an editor', async()=>{
    assert.deepEqual(parseRegedit('/S "C:\\a b.reg" /e'),
        { silent: true, files: ['C:\\a b.reg'], unknown: ['/e'] });
    const file = Uint8Array.from([...'REGEDIT4\r\n[HKCU\\A]\r\n"x"="1"\r\n']
        .map(c=>c.charCodeAt(0)));
    /** @param {boolean} yes */
    const answering = yes=>(/** @type {any} */ call)=>{
        switch (call.name)
        {
            case 'CreateFileW': return 4;
            case 'GetFileSize': return file.length;
            case 'ReadFile': return 1;
            default: return call.message?.startsWith('Adding') ? (yes ? 6 : 7) : 0;
        }
    };
    /** @param {string} line @param {boolean} yes */
    const run = async(line, yes)=>{
        /** @type {Map<number, Uint8Array>} */
        let written = new Map();
        const answer = answering(yes);
        const { context, calls, memory } = fakeContext(line, call=>{
            if (call.name === 'RegCreateKeyExW')
            {
                written.set(/** @type {number} */ (call.args?.[7]), Uint8Array.of(0x40, 0, 0, 0));
            }
            return answer(call);
        });
        written = memory;
        const read = context.read;
        // ReadFile's buffer holds the file and its count says how much.
        context.read = (at, length)=>(length === file.length ? file
            : length === 4 && calls.at(-1)?.name === 'ReadFile'
                ? Uint8Array.of(file.length, 0, 0, 0)
                : read(at, length));
        assert.equal(await runRegedit(context), 0);
        return { calls, memory };
    };
    const silent = await run('regedit /s x.reg', true);
    assert.ok(silent.calls.some(call=>call.name === 'RegSetValueExW'));
    assert.ok(!silent.calls.some(call=>call.message !== undefined), 'nothing shown');
    const asked = await run('regedit x.reg', true);
    assert.deepEqual(asked.calls.filter(call=>call.message !== undefined)
        .map(call=>call.message?.slice(0, 16)), ['Adding informati', 'The keys and val']);
    const declined = await run('regedit x.reg', false);
    assert.ok(!declined.calls.some(call=>call.name === 'RegSetValueExW'), 'No leaves it');
    const editor = await run('regedit', true);
    assert.deepEqual(editor.calls.map(call=>call.message), ['The Registry Editor is not shown'
        + ' on this machine.']);
});

test('reg import reads the file the same way, and takes exactly one', async()=>{
    assert.deepEqual(parseReg('IMPORT "C:\\x.reg"'), { operation: 'import', file: 'C:\\x.reg',
        view: 0 });
    assert.deepEqual(parseReg('import x.reg /REG:32'), { operation: 'import', file: 'x.reg',
        view: 0x200 });
    assert.ok('error' in parseReg('import x.reg /reg:32 /reg:64'));
    assert.ok('usage' in parseReg('import -H'));
    assert.ok('error' in parseReg('import'));
    assert.ok('error' in parseReg('import a.reg b.reg'));
    const { context, calls } = fakeContext('reg import missing.reg',
        call=>(call.name === 'CreateFileW' ? 0xffffffff : 0));
    assert.equal(await runReg(context), 1, 'a file that cannot be opened');
    assert.ok(!calls.some(call=>call.name === 'RegCreateKeyExW'));
});
