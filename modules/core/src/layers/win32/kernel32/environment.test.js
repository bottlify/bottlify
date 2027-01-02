/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import {
    ENVIRONMENT_NOW, TELL_ENVIRONMENT,
    createEnvironmentFunctions, createUserenvFunctions, defaultEnvironment,
    variablesOfWidth, sessionEnvironment,
} from './environment.js';
import {
    PROCESSOR, PROCESSOR_IDENTIFIER, PROCESSOR_LEVEL, PROCESSOR_REVISION,
} from './processor.js';
import { WINDOWS_VERSIONS } from './versions.js';
import { shellFolders } from '../common/known-folders.js';
import { decodeAnsi } from './locale.js';
import { argBytesOf } from '../../../system/signature.js';

const ERROR_ENVVAR_NOT_FOUND = 203;
const STARTUPINFOA_SIZE = 68;

function fakeHost(overrides = {}){
    // Dirtied on purpose. Guest memory that starts at zero makes "this block
    // ends in a terminator" true whether or not anything wrote one, which is an
    // assertion that cannot fail.
    const bytes = new Uint8Array(0x4000).fill(0xaa);
    /** @type {number[]} */
    const errors = [];
    let next = 0x1000;

    return {
        bytes,
        errors,
        commandLine: ()=>'C:\\game.exe -windowed',
        environment: ()=>({ PATH: 'C:\\WINDOWS', TEMP: 'C:\\TEMP' }),
        ...overrides,
        /** @param {number} address @param {Uint8Array} data */
        guest: guestOver(bytes),
        /** @param {number} size */
        allocate(size){
            const address = next;
            next += size + 8;
            return address;
        },
        /** @param {number} code */
        setLastError: code=>errors.push(code),
        /** @param {number} address @param {string} text */
        plant(address, text){
            for (let at = 0; at < text.length; at++)
            {
                bytes[address + at] = text.charCodeAt(at);
            }
            bytes[address + text.length] = 0;
        },
        /**
         * Bounded by the buffer rather than by the terminator: an unbounded
         * read past the end of a Uint8Array yields undefined, which is not zero,
         * so a missing terminator would grow a string until the process died
         * instead of failing an assertion.
         *
         * @param {number} address
         */
        readAnsi(address){
            let text = '';
            for (let at = 0; address + at < bytes.length && bytes[address + at] !== 0; at++)
            {
                text += String.fromCharCode(bytes[address + at]);
            }
            return text;
        },
    };
}

test('the command line is the same pointer every time it is asked for', ()=>{
    // A runtime takes it once and keeps it, then parses it into argv later. A
    // fresh copy per call works until something compares or frees the one kept.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);

    const first = fns.GetCommandLineA.handler();
    const second = fns.GetCommandLineA.handler();

    assert.equal(first, second);
    assert.equal(host.readAnsi(first), 'C:\\game.exe -windowed');
});

test('the block the process\'s parameters name is another at each change, the last let go', ()=>{
    /** @type {number[]} */
    const freed = [];
    const host = fakeHost({ free: (/** @type {number} */ at)=>freed.push(at) });
    const fns = createEnvironmentFunctions(host);
    /** @type {number[]} */
    const told = [];
    /** @type {any} */ (fns)[TELL_ENVIRONMENT]((/** @type {number} */ at)=>told.push(at));
    assert.equal(host.guest.wstr(told[0]), 'PATH=C:\\WINDOWS');
    host.plant(0x100, 'PATH');
    assert.equal(fns.SetEnvironmentVariableA.handler([0x100, 0]), 1);
    assert.equal(told.length, 2);
    assert.equal(host.guest.wstr(told[1]), 'TEMP=C:\\TEMP');
    assert.deepEqual(freed, [told[0]], 'not the one in use');
});

test('the environment block ends with the empty entry a reader stops on', ()=>{
    // A walker reads NAME=VALUE until it meets a zero-length entry. Without the
    // second terminator it reads past the end of the block.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);

    const block = fns.GetEnvironmentStrings.handler();
    const entries = [];
    let at = block;
    // Bounded, because that is exactly what a real walker is not: without the
    // closing terminator this loop is the guest reading off the end of the
    // block, and a test that discovers it by exhausting memory has found the
    // right defect in the wrong way.
    while (host.bytes[at] !== 0 && entries.length < 8)
    {
        const entry = host.readAnsi(at);
        entries.push(entry);
        at += entry.length + 1;
    }

    assert.deepEqual(entries, ['PATH=C:\\WINDOWS', 'TEMP=C:\\TEMP']);
    assert.equal(host.bytes[at], 0, 'and the block is closed by a second terminator');
});

test('the wide block is the same shape, two bytes to a character', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);

    const block = fns.GetEnvironmentStringsW.handler();
    const wide = /** @param {number} index */ index=>
        host.bytes[block + index * 2] | host.bytes[block + index * 2 + 1] << 8;

    assert.equal(String.fromCharCode(wide(0), wide(1), wide(2), wide(3)), 'PATH');
    assert.equal(wide(4), '='.charCodeAt(0));

    const total = 'PATH=C:\\WINDOWS\0TEMP=C:\\TEMP\0\0'.length;
    assert.equal(wide(total - 1), 0);
    assert.equal(wide(total - 2), 0, 'the closing pair, both wide');
});

test('freeing accepts the block that was handed out and refuses one that was not', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);

    const block = fns.GetEnvironmentStrings.handler();
    assert.equal(fns.FreeEnvironmentStringsA.handler([block]), 1);
    assert.equal(fns.FreeEnvironmentStringsA.handler([block + 4]), 0,
        'answering yes to a pointer we never gave out would hide the mistake');
});

test('the narrow and wide blocks are not each other', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);

    const narrow = fns.GetEnvironmentStrings.handler();
    const wide = fns.GetEnvironmentStringsW.handler();

    assert.notEqual(narrow, wide);
    assert.equal(fns.FreeEnvironmentStringsW.handler([narrow]), 0);
    assert.equal(fns.FreeEnvironmentStringsW.handler([wide]), 1);
});

test('a variable that exists is written out, and its length excludes the terminator', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'TEMP');

    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 64]), 7);
    assert.equal(host.readAnsi(0x200), 'C:\\TEMP');
});

test('a buffer too small reports what is needed, terminator included', ()=>{
    // The count means two different things either side of "it fits", and a
    // caller sizes its second allocation from the larger one.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'TEMP');

    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 4]), 8);
});

test('a variable that does not exist says so rather than answering empty', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'NOSUCH');

    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 64]), 0);
    assert.deepEqual(host.errors, [ERROR_ENVVAR_NOT_FOUND]);
});

test('expanding replaces the variables it knows and leaves the rest as written', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, '%TEMP%\\x %NOSUCH% 100%');

    assert.equal(fns.ExpandEnvironmentStringsA.handler([0x100, 0x200, 64]), 24);
    assert.equal(host.readAnsi(0x200), 'C:\\TEMP\\x %NOSUCH% 100%');
});

test('the A form fits only with a byte to spare, and leaves a buffer too small empty', ()=>{
    // Wine's environ test, test_ExpandEnvironmentStringsA: "Long long value"
    // (15) needs 17 bytes of room, answers 16 in them and 17 in 16.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'Long long value');

    assert.equal(fns.ExpandEnvironmentStringsA.handler([0x100, 0, 0]), 17);
    host.plant(0x200, 'abcdefghijklmnopqrstuv');
    assert.equal(fns.ExpandEnvironmentStringsA.handler([0x100, 0x200, 16]), 17);
    assert.equal(host.readAnsi(0x200), '', 'its first byte a terminator');
    host.plant(0x200, 'abcdefghijklmnopqrstuv');
    assert.equal(fns.ExpandEnvironmentStringsA.handler([0x100, 0x200, 0]), 17);
    assert.equal(host.readAnsi(0x200), '', 'even at a size of 0');
    assert.equal(fns.ExpandEnvironmentStringsA.handler([0x100, 0x200, 17]), 16);
    assert.equal(host.readAnsi(0x200), 'Long long value');
    assert.deepEqual(host.errors, [], 'the last error untouched');
});

test('the W form copies text while a character of room stays, and a value whole or not', ()=>{
    // Wine's environ test, test_ExpandEnvironmentStringsW, with TVAR=WINE.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    /** @param {number} address @param {string} text */
    const plantWide = (address, text)=>{
        [...text, '\0'].forEach((unit, at)=>{
            host.bytes[address + at * 2] = unit.charCodeAt(0) & 0xff;
            host.bytes[address + at * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
    };
    plantWide(0x80, 'TVAR');
    plantWide(0x90, 'WINE');
    assert.equal(fns.SetEnvironmentVariableW.handler([0x80, 0x90]), 1);
    /** @param {string} input @param {number} size */
    const expand = (input, size)=>{
        plantWide(0x100, input);
        plantWide(0x300, 'abcdefghijklmnopqrstuv');
        const count = fns.ExpandEnvironmentStringsW.handler([0x100, 0x300, size]);
        return [count, host.guest.wstr(0x300, 64)];
    };
    assert.deepEqual(expand('Long long value', 2), [16, 'Lbcdefghijklmnopqrstuv'],
        'text cut a character short of the room, unterminated');
    assert.deepEqual(expand('Long long value', 16), [16, 'Long long value']);
    assert.deepEqual(expand('%TVAR% long long', 0), [15, 'abcdefghijklmnopqrstuv']);
    assert.deepEqual(expand('%TVAR% long long', 4), [15, ''], 'a value that does not fit');
    assert.deepEqual(expand('%TVAR% long long', 5), [15, 'WINE'], 'a value with its terminator');
    assert.deepEqual(expand('%TVAR% long long', 7), [15, 'WINE lghijklmnopqrstuv']);
    assert.deepEqual(expand('%TVAR%%TVAR% long', 9), [14, 'WINEWINE']);
    assert.deepEqual(expand('%TVAR2% long long', 8), [18, '%TVAR2%hijklmnopqrstuv'],
        'an unset variable is text');
    assert.deepEqual(expand('%TVAR long long', 17), [16, '%TVAR long long']);
});

test('a variable\'s name is one name as Windows\' case table folds it, and no other', ()=>{
    // Names compare through RtlUpcaseUnicodeChar: ÿ finds Ÿ, but the dotless i
    // is not I and the long s not S, which JavaScript's upper case makes them.
    const host = fakeHost({ environment: ()=>({ IN: 'one', 'ŸES': 'two', S: 'three' }) });
    const fns = createEnvironmentFunctions(host);
    const ask = (/** @type {string} */ name)=>{
        [...name, '\0'].forEach((unit, index)=>{
            host.bytes[0x100 + index * 2] = unit.charCodeAt(0) & 0xff;
            host.bytes[0x100 + index * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
        return fns.GetEnvironmentVariableW.handler([0x100, 0x200, 64]);
    };
    assert.equal(ask('in'), 3);
    assert.equal(ask('ÿes'), 3);
    assert.equal(ask('ın'), 0);
    assert.equal(ask('ſ'), 0);
    assert.deepEqual(host.errors, [ERROR_ENVVAR_NOT_FOUND, ERROR_ENVVAR_NOT_FOUND]);
});

test('setting a variable is visible to the next reader', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'NEW');
    host.plant(0x140, 'value');

    assert.equal(fns.SetEnvironmentVariableA.handler([0x100, 0x140]), 1);
    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 64]), 5);
    assert.equal(host.readAnsi(0x200), 'value');
});

test('the variables as they are now, for a child made now, changes included', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'NEW');
    host.plant(0x140, 'value');
    fns.SetEnvironmentVariableA.handler([0x100, 0x140]);
    host.plant(0x180, 'TEMP');
    fns.SetEnvironmentVariableA.handler([0x180, 0]);

    const now = fns[ENVIRONMENT_NOW]();
    assert.equal(now.NEW, 'value');
    assert.equal('TEMP' in now, false, 'one removed is gone');
});

test('a null value removes the variable', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'TEMP');

    assert.equal(fns.SetEnvironmentVariableA.handler([0x100, 0]), 1);
    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 64]), 0);
});

test('a changed environment produces a new block rather than an edited one', ()=>{
    // The pointer a caller already holds keeps describing the environment it
    // asked about, which is what Windows does with a block still in hand.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    const before = fns.GetEnvironmentStrings.handler();

    host.plant(0x100, 'ADDED');
    host.plant(0x140, 'x');
    fns.SetEnvironmentVariableA.handler([0x100, 0x140]);

    const after = fns.GetEnvironmentStrings.handler();
    assert.notEqual(before, after);
    assert.equal(host.readAnsi(before), 'PATH=C:\\WINDOWS', 'the old block still reads');
});

test('GetEnvironmentVariableW reads a variable by a wide name into a wide buffer', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    const name = 'TEMP';
    for (let at = 0; at <= name.length; at++)
    {
        host.bytes[0x200 + at * 2] = at < name.length ? name.charCodeAt(at) : 0;
        host.bytes[0x201 + at * 2] = 0;
    }
    assert.equal(fns.GetEnvironmentVariableW.handler([0x200, 0x300, 2]), 8,
        'too short: the size wanted, terminator included');
    assert.equal(fns.GetEnvironmentVariableW.handler([0x200, 0x300, 0x40]), 7);
    assert.equal(host.guest.wstr(0x300, 0x40), 'C:\\TEMP');
    assert.notEqual(fns.GetEnvironmentStringsA.handler(), 0, 'the block under its A name too');
});

test('a process no parent started has a startup record of its size and nothing else', ()=>{
    // dwFlags of zero is how a program is told not to read the rest, so every
    // other field being zero is the answer rather than a placeholder.
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.bytes.fill(0x5a, 0x300, 0x300 + STARTUPINFOA_SIZE);

    fns.GetStartupInfoA.handler([0x300]);
    const view = new DataView(host.bytes.buffer);
    assert.equal(view.getUint32(0x300, true), STARTUPINFOA_SIZE);
    assert.equal(view.getUint32(0x300 + 44, true), 0, 'dwFlags');
    assert.deepEqual([...host.bytes.slice(0x304, 0x300 + 56)], new Array(52).fill(0));
    // No STARTF_USESTDHANDLES: the ANSI form answers INVALID_HANDLE_VALUE for
    // each standard handle, the wide form leaves the caller's fields alone.
    assert.deepEqual([56, 60, 64].map(at=>view.getUint32(0x300 + at, true)),
        [0xffffffff, 0xffffffff, 0xffffffff]);
    host.bytes.fill(0x5a, 0x300, 0x300 + STARTUPINFOA_SIZE);
    fns.GetStartupInfoW.handler([0x300]);
    assert.deepEqual([56, 60, 64].map(at=>view.getUint32(0x300 + at, true)),
        [0x5a5a5a5a, 0x5a5a5a5a, 0x5a5a5a5a]);
    assert.equal(view.getUint32(0x300 + 44, true), 0, 'the rest written');
});

test('the system directory is inside the windows one, as a program assumes', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);

    assert.equal(fns.GetWindowsDirectoryA.handler([0x200, 64]), 10);
    assert.equal(host.readAnsi(0x200), 'C:\\WINDOWS');

    assert.equal(fns.GetSystemDirectoryA.handler([0x280, 64]), 19);
    assert.equal(host.readAnsi(0x280), 'C:\\WINDOWS\\system32');

    assert.equal(fns.GetSystemDirectoryA.handler([0x280, 4]), 20, 'too small: what is needed');
});

test('the system Windows directory is the Windows directory: this is no terminal server', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    assert.equal(fns.GetSystemWindowsDirectoryA.handler([0x200, 64]), 10);
    assert.equal(host.readAnsi(0x200), 'C:\\WINDOWS');
    assert.equal(fns.GetSystemWindowsDirectoryW.handler([0x300, 64]), 10);
    assert.equal(host.guest.wstr(0x300, 64), 'C:\\WINDOWS');
    assert.equal(fns.GetSystemWindowsDirectoryW.handler([0x300, 10]), 11,
        'too small: what is needed');
    assert.deepEqual([argBytesOf(fns.GetSystemWindowsDirectoryA),
        argBytesOf(fns.GetSystemWindowsDirectoryW)], [8, 8]);
});

/** The processor as one machine of one processor defines it in every Windows. */
const PROCESSOR_VARIABLES = Object.freeze({
    NUMBER_OF_PROCESSORS: '1',
    PROCESSOR_ARCHITECTURE: 'x86',
    PROCESSOR_IDENTIFIER: 'x86 Family 6 Model 26 Stepping 5, GenuineIntel',
    PROCESSOR_LEVEL: '6',
    PROCESSOR_REVISION: '1a05',
});

/** What every Windows defines of the machine and the one signed in, whatever its layout. */
const MACHINE_VARIABLES = Object.freeze({
    ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe', COMPUTERNAME: 'BOTTLIFY', HOMEDRIVE: 'C:',
    LOGONSERVER: '\\\\BOTTLIFY', OS: 'Windows_NT', SESSIONNAME: 'Console', SystemDrive: 'C:',
    USERDOMAIN: 'BOTTLIFY', USERNAME: 'User',
});

test('a process starts with the profile variables of the machine\'s layout', ()=>{
    // The same folders the registry and the shell name: a program that joins
    // %APPDATA% and one that asks SHGetFolderPath arrive at one directory.
    const xp = WINDOWS_VERSIONS.winxp;
    assert.deepEqual(defaultEnvironment(xp, shellFolders(xp)), {
        ALLUSERSPROFILE: 'C:\\Documents and Settings\\All Users',
        APPDATA: 'C:\\Documents and Settings\\User\\Application Data',
        CommonProgramFiles: 'C:\\Program Files\\Common Files',
        ...MACHINE_VARIABLES,
        HOMEPATH: '\\Documents and Settings\\User',
        PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH',
        ...PROCESSOR_VARIABLES,
        Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\Wbem',
        ProgramFiles: 'C:\\Program Files',
        SystemRoot: 'C:\\WINDOWS',
        TEMP: 'C:\\WINDOWS\\TEMP',
        TMP: 'C:\\WINDOWS\\TEMP',
        USERPROFILE: 'C:\\Documents and Settings\\User',
        windir: 'C:\\WINDOWS',
    }, 'XP has no LOCALAPPDATA, ProgramData or PUBLIC: they came with Vista');
    const win2000 = WINDOWS_VERSIONS.win2000;
    assert.deepEqual(defaultEnvironment(win2000, shellFolders(win2000)),
        defaultEnvironment(xp, shellFolders(xp)));

    const seven = WINDOWS_VERSIONS.win7;
    assert.deepEqual(defaultEnvironment(seven, shellFolders(seven)), {
        ALLUSERSPROFILE: 'C:\\ProgramData',
        APPDATA: 'C:\\Users\\User\\AppData\\Roaming',
        CommonProgramFiles: 'C:\\Program Files\\Common Files',
        LOCALAPPDATA: 'C:\\Users\\User\\AppData\\Local',
        ...MACHINE_VARIABLES,
        HOMEPATH: '\\Users\\User',
        PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
        ...PROCESSOR_VARIABLES,
        Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\Wbem',
        ProgramData: 'C:\\ProgramData',
        ProgramFiles: 'C:\\Program Files',
        PUBLIC: 'C:\\Users\\Public',
        SystemRoot: 'C:\\WINDOWS',
        TEMP: 'C:\\WINDOWS\\TEMP',
        TMP: 'C:\\WINDOWS\\TEMP',
        USERPROFILE: 'C:\\Users\\User',
        windir: 'C:\\WINDOWS',
    });
    const ten = WINDOWS_VERSIONS.win10;
    assert.deepEqual(defaultEnvironment(ten, shellFolders(ten)),
        defaultEnvironment(seven, shellFolders(seven)));

    for (const windows of [xp, seven])
    {
        const names = Object.keys(defaultEnvironment(windows, shellFolders(windows)));
        assert.deepEqual(names, [...names].sort((a, b)=>(a.toUpperCase() < b.toUpperCase() ? -1
            : 1)), 'in the order Windows keeps the block, whatever the case');
    }
});

test('on a 64-bit Windows a 32-bit process\'s program folders are Program Files (x86), and both'
    + ' widths\' are named', ()=>{
    const seven = WINDOWS_VERSIONS.win7;
    const narrow = defaultEnvironment(seven, shellFolders(seven, { machine64: true }), 1,
        { wow64: true });
    assert.equal(narrow.ProgramFiles, 'C:\\Program Files (x86)');
    assert.equal(narrow.CommonProgramFiles, 'C:\\Program Files (x86)\\Common Files');
    assert.equal(narrow['ProgramFiles(x86)'], 'C:\\Program Files (x86)');
    assert.equal(narrow['CommonProgramFiles(x86)'], 'C:\\Program Files (x86)\\Common Files');
    assert.equal(narrow.ProgramW6432, 'C:\\Program Files');
    assert.equal(narrow.CommonProgramW6432, 'C:\\Program Files\\Common Files');
    const wide = defaultEnvironment(seven, shellFolders(seven, { machine64: true, long: true }), 1,
        { long: true });
    assert.equal(wide.ProgramFiles, 'C:\\Program Files');
    assert.equal(wide['ProgramFiles(x86)'], 'C:\\Program Files (x86)');
    const names = Object.keys(narrow);
    assert.deepEqual(names, [...names].sort((a, b)=>(a.toUpperCase() < b.toUpperCase() ? -1 : 1)));
});

test('NUMBER_OF_PROCESSORS is the machine\'s count, and the processor the registry names', ()=>{
    // The identifier is the registry's with the vendor after it, the level the
    // family and the revision model and stepping in four hex digits, as
    // GetSystemInfo gives them.
    const xp = WINDOWS_VERSIONS.winxp;
    const variables = defaultEnvironment(xp, shellFolders(xp), 4);
    assert.equal(variables.NUMBER_OF_PROCESSORS, '4');
    assert.equal(variables.PROCESSOR_IDENTIFIER, `${PROCESSOR_IDENTIFIER}, ${PROCESSOR.vendor}`);
    assert.equal(Number(variables.PROCESSOR_LEVEL), PROCESSOR_LEVEL);
    assert.equal(parseInt(variables.PROCESSOR_REVISION, 16), PROCESSOR_REVISION);
});

test('text in the upper half of the ANSI page goes back as the bytes it was read from', ()=>{
    // The memory layer reads an ANSI string as Windows-1252, where 0x80 is the
    // euro sign, 0x99 the trade mark and 0x97 an em dash; a variable, the block
    // and the command line are written back in that page.
    const host = fakeHost({ commandLine: ()=>'C:\\\u20ac\\game.exe' });
    host.guest.cstr = (address, maxLength)=>decodeAnsi(
        host.bytes.subarray(address, host.bytes.indexOf(0, address)).subarray(0, maxLength));
    const fns = createEnvironmentFunctions(host);
    const value = [0x80, 0x99, 0x97, 0xe9];
    host.plant(0x3000, 'X');
    host.bytes.set([...value, 0], 0x3010);
    /** @param {number} address @param {number} length */
    const bytesAt = (address, length)=>[...host.bytes.subarray(address, address + length)];

    assert.equal(fns.SetEnvironmentVariableA.handler([0x3000, 0x3010]), 1);
    assert.equal(fns.GetEnvironmentVariableA.handler([0x3000, 0x3100, 32]), value.length);
    assert.deepEqual(bytesAt(0x3100, value.length + 1), [...value, 0]);

    host.plant(0x3020, '%X%');
    assert.equal(fns.ExpandEnvironmentStringsA.handler([0x3020, 0x3200, 32]), value.length + 1);
    assert.deepEqual(bytesAt(0x3200, value.length + 1), [...value, 0]);

    const block = fns.GetEnvironmentStrings.handler();
    const entry = host.bytes.indexOf(0x58, block);
    assert.deepEqual(bytesAt(entry, value.length + 3), [0x58, 0x3d, ...value, 0]);

    assert.deepEqual(bytesAt(fns.GetCommandLineA.handler() + 3, 2), [0x80, 0x5c]);
});

test('the wide forms answer the windows directory and expand as the A forms do', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    /** @param {number} address @param {string} text */
    const plantWide = (address, text)=>{
        [...text, '\0'].forEach((unit, at)=>{
            host.bytes[address + at * 2] = unit.charCodeAt(0) & 0xff;
            host.bytes[address + at * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
    };

    assert.equal(argBytesOf(fns.GetWindowsDirectoryW), 8);
    assert.equal(fns.GetWindowsDirectoryW.handler([0x200, 64]), 10);
    assert.equal(host.guest.wstr(0x200, 64), 'C:\\WINDOWS');
    assert.equal(host.bytes[0x200 + 20] | host.bytes[0x200 + 21], 0, 'terminated');
    assert.equal(fns.GetWindowsDirectoryW.handler([0x200, 10]), 11, 'too small: what is needed');

    plantWide(0x100, '%TEMP%\\\u3042 %NOSUCH%');
    assert.equal(argBytesOf(fns.ExpandEnvironmentStringsW), 12);
    const expanded = 'C:\\TEMP\\\u3042 %NOSUCH%';
    assert.equal(fns.ExpandEnvironmentStringsW.handler([0x100, 0, 0]), expanded.length + 1);
    assert.equal(fns.ExpandEnvironmentStringsW.handler([0x100, 0x300, 64]), expanded.length + 1);
    assert.equal(host.guest.wstr(0x300, 64), expanded);
});

test('CreateEnvironmentBlock hands out the process\'s block, and Destroy frees it', ()=>{
    const memory = new Uint8Array(16);
    /** @type {number[]} */
    const freed = [];
    /** @type {number[]} */
    const errors = [];
    const fns = createUserenvFunctions({
        block: ()=>0x5000,
        free: block=>freed.push(block) && 1,
        guest: guestOver(memory),
        setLastError: code=>errors.push(code),
    });
    assert.equal(fns.CreateEnvironmentBlock.handler([4, 0, 1]), 1);
    assert.equal(new DataView(memory.buffer).getUint32(4, true), 0x5000);
    assert.equal(fns.DestroyEnvironmentBlock.handler([0x5000]), 1);
    assert.deepEqual(freed, [0x5000]);
    assert.equal(fns.CreateEnvironmentBlock.handler([0, 0, 1]), 0);
    assert.deepEqual(errors, [87], 'no pointer is ERROR_INVALID_PARAMETER');
});

test('userenv tells the user\'s profile folder and the folder of all of them', ()=>{
    const memory = new Uint8Array(0x1000);
    const view = new DataView(memory.buffer);
    /** @type {number[]} */
    const errors = [];
    const guest = guestOver(memory);
    const fns = createUserenvFunctions({ block: ()=>0, free: ()=>1, guest,
        profile: 'C:\\Users\\player', setLastError: code=>errors.push(code) });
    for (const letter of /** @type {const} */ (['A', 'W']))
    {
        for (const [name, before, folder] of /** @type {[string, number[], string][]} */ ([
            ['GetUserProfileDirectory', [0x99], 'C:\\Users\\player'],
            ['GetProfilesDirectory', [], 'C:\\Users']]))
        {
            const ask = (/** @type {number} */ out, /** @type {number} */ size)=>
                /** @type {any} */ (fns)[`${name}${letter}`].handler([...before, out, size]);
            view.setUint32(8, 1, true);
            assert.equal(ask(0x100, 8), 0);
            assert.deepEqual([errors.at(-1), view.getUint32(8, true)], [122, folder.length + 1]);
            assert.equal(ask(0x100, 8), name === 'GetProfilesDirectory' ? folder.length + 1 : 1);
            assert.equal(guest[letter].read(0x100), folder);
            assert.equal(ask(0x100, 0), 0);
            assert.equal(errors.at(-1), 87, 'no length');
            assert.equal(ask(0, 8), 0);
            assert.equal(errors.at(-1), letter === 'A' ? 87 : 122,
                'no buffer: the wide one is asked so for the length');
        }
    }
});

test('a name finds its variable whatever its case, and the block keeps the first spelling', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    host.plant(0x100, 'SomeWildName');
    host.plant(0x140, 'sOMEwILDnAME');
    host.plant(0x180, 'SomeWildValue');
    host.plant(0x1c0, '');
    assert.equal(fns.SetEnvironmentVariableA.handler([0x100, 0x180]), 1);
    assert.equal(fns.GetEnvironmentVariableA.handler([0x140, 0x200, 64]), 13);
    assert.equal(host.readAnsi(0x200), 'SomeWildValue');

    // Set to empty through the other spelling: the same variable, now "".
    assert.equal(fns.SetEnvironmentVariableA.handler([0x140, 0x1c0]), 1);
    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 64]), 0);
    assert.equal(host.readAnsi(0x200), '');
    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0, 0]), 1, 'the terminator');
    const block = fns.GetEnvironmentStringsA.handler();
    let text = '';
    for (let at = block; host.bytes[at] !== 0 || host.bytes[at + 1] !== 0; at++)
    {
        text += String.fromCharCode(host.bytes[at] || 10);
    }
    assert.match(text, /^SomeWildName=$/m);

    assert.equal(fns.SetEnvironmentVariableA.handler([0x140, 0]), 1, 'deleted by either spelling');
    assert.equal(fns.GetEnvironmentVariableA.handler([0x100, 0x200, 64]), 0);
    assert.equal(host.errors.at(-1), ERROR_ENVVAR_NOT_FOUND);
});

test('a NULL name names nothing, and a NULL source expands to the empty string', ()=>{
    const host = fakeHost();
    const fns = createEnvironmentFunctions(host);
    assert.equal(fns.GetEnvironmentVariableA.handler([0, 0x200, 64]), 0);
    assert.equal(fns.GetEnvironmentVariableW.handler([0, 0, 0]), 0);
    assert.deepEqual(host.errors, [ERROR_ENVVAR_NOT_FOUND, ERROR_ENVVAR_NOT_FOUND]);
    assert.equal(fns.SetEnvironmentVariableA.handler([0, 0]), 0);
    assert.equal(host.errors.at(-1), 87, 'ERROR_INVALID_PARAMETER');
    assert.equal(fns.ExpandEnvironmentStringsA.handler([0, 0x200, 64]), 1);
    assert.equal(fns.ExpandEnvironmentStringsW.handler([0, 0x200, 64]), 1);
});

test('a process on a 64-bit machine sees its own architecture whatever its parent handed it', ()=>{
    const parent64 = { Path: 'C:\\WINDOWS', Processor_Architecture: 'AMD64' };
    assert.deepEqual(variablesOfWidth(parent64, { long: false, wow64: true }),
        { Path: 'C:\\WINDOWS', Processor_Architecture: 'x86', PROCESSOR_ARCHITEW6432: 'AMD64' });
    const parent32 = { PROCESSOR_ARCHITECTURE: 'x86', processor_architew6432: 'AMD64', TEMP: 'T' };
    assert.deepEqual(variablesOfWidth(parent32, { long: true, wow64: false }),
        { PROCESSOR_ARCHITECTURE: 'AMD64', TEMP: 'T' });
    assert.deepEqual(variablesOfWidth({}, { long: false, wow64: true }),
        { PROCESSOR_ARCHITECTURE: 'x86', PROCESSOR_ARCHITEW6432: 'AMD64' });
});

test('a child of the other width has its own program folders, one of the same width its parent\'s',
    ()=>{
        // "WOW64 Implementation Details", Microsoft's: the variables WOW64 sets a process of the
        // other width.
        const [native, narrow] = ['D:\\Programs', 'D:\\Programs32'];
        const named = { 'CommonProgramFiles(x86)': `${narrow}\\Common`,
            CommonProgramW6432: `${native}\\Common`, 'ProgramFiles(x86)': narrow,
            ProgramW6432: native };
        const own = (/** @type {string} */ folder)=>({ ProgramFiles: folder,
            CommonProgramFiles: `${folder}\\Common` });
        const parent64 = { ...named, ...own(native), PROCESSOR_ARCHITECTURE: 'AMD64' };
        const parent32 = { ...named, ...own(narrow), PROCESSOR_ARCHITECTURE: 'x86',
            PROCESSOR_ARCHITEW6432: 'AMD64' };
        const [wide, wow64] = [{ long: true, wow64: false }, { long: false, wow64: true }];
        assert.deepEqual(variablesOfWidth(parent64, wow64), parent32);
        assert.deepEqual(variablesOfWidth(parent32, wide), parent64);
        // What a parent of the same width set is what its child gets.
        const moved = { ...parent32, ProgramFiles: 'E:\\' };
        assert.deepEqual(variablesOfWidth(moved, wow64), moved);
        // Before Windows 7 no ProgramW6432 is there: it is what the 64-bit parent's folder was.
        const { ProgramW6432, CommonProgramW6432, ...vista } = parent64;
        assert.deepEqual(variablesOfWidth(vista, wow64), parent32,
            `${ProgramW6432} and ${CommonProgramW6432} from ProgramFiles`);
    });

test('a session starts with what the registry\'s environment keys hold, Path joined', ()=>{
    // An installer that adds its folder to the system Path (Windows
    // Installer's `[~];...`) is heard by every program started after it.
    const base = { Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS', SystemRoot: 'C:\\WINDOWS',
        TEMP: 'C:\\WINDOWS\\TEMP' };
    const block = sessionEnvironment(base, [
        { name: 'PATH', value: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\Vendor\\Common',
            expand: false },
        { name: 'VENDOR_HOME', value: '%SystemRoot%\\Vendor', expand: true },
        { name: 'LITERAL', value: '%SystemRoot%', expand: false },
    ], [
        { name: 'Path', value: '%VENDOR_HOME%\\bin', expand: true },
        { name: 'TEMP', value: 'C:\\Users\\User\\Temp', expand: false },
    ]);
    assert.deepEqual(block, {
        Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\Vendor\\Common;C:\\WINDOWS\\Vendor\\bin',
        SystemRoot: 'C:\\WINDOWS',
        TEMP: 'C:\\Users\\User\\Temp',
        VENDOR_HOME: 'C:\\WINDOWS\\Vendor',
        LITERAL: '%SystemRoot%',
    }, 'the machine\'s over the defaults, the user\'s over those, each name as first spelled');
    assert.deepEqual(sessionEnvironment(base, [], []), base, 'nothing there: the defaults');
});
