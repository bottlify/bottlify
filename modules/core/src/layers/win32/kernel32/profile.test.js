/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { heapGuest, heapOver, readIntoPieces } from '../common/guest.fixture.js';
import { createProfileFunctions } from './profile.js';
import { decodeAnsi } from './locale.js';
import { readIntoBy } from './vfs.js';
import { argBytesOf } from '../../../system/signature.js';

/** Addresses the fixtures use; nothing about them matters but that they differ. */
const SECTION = 0x100;
const KEY = 0x140;
const DEFAULT = 0x180;
const FILE = 0x1c0;
const VALUE = 0x200;
const OUT = 0x400;

/** Where the heap's blocks begin, past the addresses the fixtures use. */
const HEAP = 0x1000;

function fakeMemory(){
    const bytes = new Uint8Array(4 << 20);
    return {
        bytes,
        guest: heapGuest(bytes),
        heap: heapOver(HEAP, bytes.length),
        /** @param {number} address @param {string} text */
        put(address, text){
            for (let i = 0; i < text.length; i++)
            {
                bytes[address + i] = text.charCodeAt(i) & 0xff;
            }
            bytes[address + text.length] = 0;
            return address;
        },
        /** @param {number} address @param {number} count */
        raw: (address, count)=>String.fromCharCode(...bytes.subarray(address, address + count)),
    };
}

/** The slice of the filesystem contract the profile family uses. */
/**
 * A volume's numbering as the filesystem keeps it: a number per file, given
 * the first time it is asked for, the same for the same path whatever its case.
 */
function numbering(){
    /** @type {Map<string, { id: number, path: string }>} */
    const ids = new Map();
    return {
        /** @param {string} path */
        fileId: path=>{
            const key = path.toLowerCase();
            if (!ids.has(key))
            {
                ids.set(key, { id: 64 + ids.size, path });
            }
            return /** @type {{ id: number }} */ (ids.get(key)).id;
        },
        /** @param {string} path @param {number} id */
        pathOfFileId: (path, id)=>[...ids.values()].find(one=>one.id === id
            && one.path.slice(0, 2).toLowerCase() === path.slice(0, 2).toLowerCase())?.path
            ?? null,
    };
}

function fakeFiles(){
    /** @type {Map<string, Uint8Array>} */
    const nodes = new Map();
    return {
        nodes,
        /** @param {string} path @param {string} text */
        put: (path, text)=>nodes.set(path,
            Uint8Array.from(text, character=>character.charCodeAt(0) & 0xff)),
        /** @param {string} path */
        text: path=>String.fromCharCode(.../** @type {Uint8Array} */ (nodes.get(path))),
        /** @param {string} path */
        stat: path=>(nodes.has(path)
            ? { exists: true, isDirectory: false,
                size: /** @type {Uint8Array} */ (nodes.get(path)).length }
            : null),
        /** @param {string} path @param {import('./files.js').OpenMode} mode */
        open(path, mode){
            if (!nodes.has(path) && !mode.create)
            {
                return null;
            }
            if (!nodes.has(path) || mode.truncate)
            {
                nodes.set(path, new Uint8Array(0));
            }
            return { path };
        },
        /** @param {{ path: string }} node @param {number} offset @param {number} length */
        read(node, offset, length){
            return /** @type {Uint8Array} */ (nodes.get(node.path)).slice(offset, offset + length);
        },
        /** @param {{ path: string }} node @param {number} offset @param {number} length */
        readInto: readIntoBy((node, offset, length)=>
            /** @type {Uint8Array} */ (nodes.get(node.path)).slice(offset, offset + length)),
        /** @param {{ path: string }} node @param {number} offset @param {Uint8Array} bytes */
        write(node, offset, bytes){
            const held = /** @type {Uint8Array} */ (nodes.get(node.path));
            const grown = new Uint8Array(Math.max(held.length, offset + bytes.length));
            grown.set(held);
            grown.set(bytes, offset);
            nodes.set(node.path, grown);
            return bytes.length;
        },
        /** @param {{ path: string }} node @param {number} size */
        truncate(node, size){
            nodes.set(node.path, /** @type {Uint8Array} */ (nodes.get(node.path)).slice(0, size));
        },
        close(){},
        remove: ()=>false,
        mkdir: ()=>false,
        rename: ()=>false,
        list: ()=>[],
        ...numbering(),
        currentDirectory: ()=>'C:\\WORK',
        setCurrentDirectory(){},
    };
}

function setup(){
    const memory = fakeMemory();
    const files = fakeFiles();
    /** @type {number[]} */
    const errors = [];
    const fns = createProfileFunctions({
        guest: memory.guest,
        heap: memory.heap,
        files,
        setLastError: code=>{
            errors.push(code);
        },
    });
    return { memory, files, fns, errors };
}

const INI = [
    '; a comment',
    '[Startup]',
    'EngineDir = "C:\\Temp\\_is12"  ',
    'FolderCount=2',
    "Quoted='x'",
    'Negative= -5',
    'Mixed=12abc',
    'Words=none',
    '',
    '[Other]',
    'Key=Value',
].join('\r\n') + '\r\n';

test('a value is found by section and key, folded, stripped of blanks and one pair of quotes', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
    memory.put(DEFAULT, 'dflt  ');

    memory.put(SECTION, 'startup');
    memory.put(KEY, 'enginedir');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 13);
    assert.equal(memory.guest.cstr(OUT, 64), 'C:\\Temp\\_is12');

    memory.put(KEY, 'Quoted');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 1);
    assert.equal(memory.guest.cstr(OUT, 64), 'x');

    memory.put(KEY, 'Missing');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 4);
    assert.equal(memory.guest.cstr(OUT, 64), 'dflt', 'the default, less its trailing blanks');

    memory.put(SECTION, 'Nowhere');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 64, FILE]), 0);
    assert.equal(memory.guest.cstr(OUT, 64), '', 'a NULL default is the empty string');
});

test('a profile is parsed where the volume holds it, no copy of the file made', ()=>{
    // A program reads its settings a key at a time, each call reading the file
    // again: a whole-file array each time was garbage the size of the file.
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
    files.read = ()=>{
        throw new Error('a whole-file copy');
    };
    /**
     * @param {{ path: string }} node @param {number} offset @param {number} length
     * @param {(bytes: Uint8Array, at: number) => void} put
     */
    files.readInto = (node, offset, length, put)=>{
        const held = /** @type {Uint8Array} */ (files.nodes.get(node.path)).subarray(offset,
            offset + length);
        put(held, 0);
        return held.length;
    };
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
    memory.put(DEFAULT, '');
    memory.put(SECTION, 'Other');
    memory.put(KEY, 'Key');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 5);
    assert.equal(memory.guest.cstr(OUT, 64), 'Value');
});

/**
 * A volume that hands a file in pieces of 64 KiB, as one larger than a
 * mebibyte is held, and refuses to make a copy of it.
 *
 * @param {ReturnType<typeof fakeFiles>} files
 */
function inPieces(files){
    files.read = ()=>{
        throw new Error('a whole-file copy');
    };
    files.readInto = readIntoPieces(node=>/** @type {Uint8Array} */ (files.nodes.get(node.path)));
}

/** A profile past a mebibyte: a padding section of long lines, then [Other]. */
const LARGE_INI = `[Padding]\r\n${`Pad=${'x'.repeat(250)}\r\n`.repeat(5000)}${INI}`;

/** Where the large profile is. */
const LARGE_PATH = 'C:\\WINDOWS\\TEMP\\large.ini';

test('a profile the volume holds in pieces is parsed in the program heap and freed', ()=>{
    // Windows reads a profile into the process heap to parse it; an array of
    // the file's size beside the guest's memory was a second copy of it.
    const { memory, files, fns } = setup();
    files.put(LARGE_PATH, LARGE_INI);
    assert.ok(LARGE_INI.length > 1 << 20);
    inPieces(files);
    let allocated = 0;
    const { allocate } = memory.heap;
    memory.heap.allocate = bytes=>(allocated = allocate(bytes));
    memory.put(FILE, LARGE_PATH);
    memory.put(DEFAULT, '');
    memory.put(SECTION, 'Other');
    memory.put(KEY, 'Key');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 5);
    assert.equal(memory.guest.cstr(OUT, 64), 'Value');
    assert.ok(isDeepStrictEqual(memory.bytes.subarray(allocated, allocated + LARGE_INI.length),
        files.nodes.get(LARGE_PATH)), 'the file was read into a block of the heap');
    assert.equal(memory.heap.live.size, 0, 'and the block freed once parsed');
});

test('a profile in pieces with no room in the heap reads as one that could not be opened', ()=>{
    const { memory, files, fns, errors } = setup();
    files.put(LARGE_PATH, LARGE_INI);
    inPieces(files);
    memory.heap.allocate = ()=>0;
    memory.put(FILE, LARGE_PATH);
    memory.put(DEFAULT, 'dflt');
    memory.put(SECTION, 'Other');
    memory.put(KEY, 'Key');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 4,
        'the default, as for a file that is not there');
    assert.equal(memory.guest.cstr(OUT, 64), 'dflt');
    assert.deepEqual(errors, [8], 'ERROR_NOT_ENOUGH_MEMORY');
});

test('a buffer too small is cut one short for a value and two short for a list', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
    memory.put(SECTION, 'Startup');
    memory.put(KEY, 'EngineDir');

    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 4, FILE]), 3);
    assert.equal(memory.raw(OUT, 4), 'C:\\\0');

    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, 0, 0, OUT, 64, FILE]),
        'EngineDir\0FolderCount\0Quoted\0Negative\0Mixed\0Words\0'.length);
    assert.equal(memory.raw(OUT, 12), 'EngineDir\0Fo', 'keys, each NUL-terminated');
    assert.equal(fns.GetPrivateProfileStringA.handler([0, 0, 0, OUT, 64, FILE]),
        'Startup\0Other\0'.length);
    assert.equal(memory.raw(OUT, 15), 'Startup\0Other\0\0', 'sections, ended by a second NUL');

    assert.equal(fns.GetPrivateProfileStringA.handler([0, 0, 0, OUT, 6, FILE]), 4);
    assert.equal(memory.raw(OUT, 6), 'Star\0\0');

    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 0, FILE]), 0,
        'no room is no answer');
});

test('an integer is read the way the C runtime reads one, and a missing key is the default', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
    memory.put(SECTION, 'Startup');

    memory.put(KEY, 'FolderCount');
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, 7, FILE]), 2);
    memory.put(KEY, 'Negative');
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, 7, FILE]), 0xfffffffb);
    memory.put(KEY, 'Mixed');
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, 7, FILE]), 12);
    memory.put(KEY, 'Words');
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, 7, FILE]), 0,
        'a key that is there but not a number is zero, not the default');
    memory.put(KEY, 'Missing');
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, -1, FILE]), 0xffffffff,
        'the default, as the unsigned value the signature promises');
});

test('a bare file name lives in the Windows directory and a missing file is all defaults', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\win.ini', '[Fonts]\r\nFace=Arial\r\n');
    memory.put(FILE, 'win.ini');
    memory.put(SECTION, 'Fonts');
    memory.put(KEY, 'Face');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 64, FILE]), 5);
    assert.equal(memory.guest.cstr(OUT, 64), 'Arial');

    memory.put(FILE, 'nothing.ini');
    memory.put(DEFAULT, 'd');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 1);
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, 9, FILE]), 9);
    assert.equal(files.nodes.has('C:\\WINDOWS\\nothing.ini'), false, 'a read creates nothing');
});

test('a write replaces a key in place, adds what is missing, and removes with NULL', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\_isdelet.ini', INI);
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\_isdelet.ini');
    memory.put(SECTION, 'Startup');
    memory.put(KEY, 'FolderCount');
    memory.put(VALUE, '3');

    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    const lines = files.text('C:\\WINDOWS\\TEMP\\_isdelet.ini').split('\r\n');
    assert.equal(lines[0], '; a comment', 'the rest of the file is as it was');
    assert.equal(lines[3], 'FolderCount=3');
    assert.equal(lines[4], "Quoted='x'");

    memory.put(KEY, 'File0');
    memory.put(VALUE, 'C:\\Temp\\a.tmp');
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 64, FILE]), 13);
    assert.equal(memory.guest.cstr(OUT, 64), 'C:\\Temp\\a.tmp');
    assert.match(files.text('C:\\WINDOWS\\TEMP\\_isdelet.ini'),
        /File0=C:\\Temp\\a\.tmp\r\n\[Other\]/, 'a new key goes at the end of its section');

    memory.put(SECTION, 'Fresh');
    memory.put(KEY, 'K');
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    assert.match(files.text('C:\\WINDOWS\\TEMP\\_isdelet.ini'),
        /\[Fresh\]\r\nK=C:\\Temp\\a\.tmp\r\n$/);

    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, 0, FILE]), 1);
    assert.doesNotMatch(files.text('C:\\WINDOWS\\TEMP\\_isdelet.ini'), /K=/,
        'a NULL string removes the key');
    memory.put(SECTION, 'Other');
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, 0, 0, FILE]), 1);
    assert.doesNotMatch(files.text('C:\\WINDOWS\\TEMP\\_isdelet.ini'), /Other|Key=Value/,
        'a NULL key removes the section');

    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\new.ini');
    memory.put(SECTION, 'S');
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    assert.equal(files.text('C:\\WINDOWS\\TEMP\\new.ini'), '[S]\r\nK=C:\\Temp\\a.tmp\r\n',
        'a write creates the file');
    assert.equal(fns.WritePrivateProfileStringA.handler([0, KEY, VALUE, FILE]), 0,
        'a NULL section is refused');
});

test('a file\'s text ends at a NUL, which a rewrite does not carry on', ()=>{
    // A program that writes its file as a C string writes the terminator too;
    // the section added after it has to be readable, not hidden behind it.
    const { memory, files, fns } = setup();
    files.put('C:\\test.ini', '[TestApp]\r\nAnotherKey=asdf\r\n\0');
    memory.put(FILE, 'C:\\test.ini');
    memory.put(SECTION, 'AnotherApp');
    memory.put(KEY, 'NewKey');
    memory.put(VALUE, 'AValue');

    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    assert.equal(files.text('C:\\test.ini'),
        '[TestApp]\r\nAnotherKey=asdf\r\n[AnotherApp]\r\nNewKey=AValue\r\n');
});

test('a section is read back as its entries, key=value each, and win.ini is a fixed name', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
    memory.put(SECTION, 'Other');

    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 64, FILE]),
        'Key=Value\0'.length);
    assert.equal(memory.raw(OUT, 11), 'Key=Value\0\0');
    memory.put(SECTION, 'Nowhere');
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 64, FILE]), 0);
    assert.equal(memory.raw(OUT, 1), '\0');
    assert.equal(argBytesOf(fns.GetPrivateProfileSectionA), 16);

    assert.equal(fns.GetPrivateProfileSectionNamesA.handler([OUT, 64, FILE]),
        'Startup Other '.length);
    assert.equal(memory.raw(OUT, 15), 'Startup Other  ');
    assert.equal(fns.GetPrivateProfileSectionNamesA.handler([OUT, 6, FILE]), 4,
        'cut two short, like every list');
    assert.equal(memory.raw(OUT, 6), 'Star  ');
    assert.equal(argBytesOf(fns.GetPrivateProfileSectionNamesA), 12);

    memory.put(SECTION, 'Desktop');
    memory.put(KEY, 'Wallpaper');
    memory.put(VALUE, 'none');
    assert.equal(fns.WriteProfileStringA.handler([SECTION, KEY, VALUE]), 1);
    assert.equal(files.text('C:\\WINDOWS\\win.ini'), '[Desktop]\r\nWallpaper=none\r\n');
    assert.equal(fns.GetProfileStringA.handler([SECTION, KEY, 0, OUT, 64]), 4);
    assert.equal(memory.guest.cstr(OUT, 64), 'none');
    assert.equal(fns.GetProfileIntA.handler([SECTION, KEY, 7]), 0, 'a word is zero');
    assert.equal(argBytesOf(fns.GetProfileStringA), 20);
    assert.equal(argBytesOf(fns.GetProfileIntA), 12);
    assert.equal(argBytesOf(fns.WriteProfileStringA), 12);
});

test('a structure is kept as hex with a checksum, and read back only whole and intact', ()=>{
    // Wine's profile test: "abacus" and its terminator are 616261637573006F,
    // the last byte the sum of the others; a length or a checksum that does
    // not match is refused rather than read as far as it goes.
    const ERROR_BAD_LENGTH = 24;
    const ERROR_INVALID_DATA = 13;
    const memory = fakeMemory();
    const files = fakeFiles();
    /** @type {number[]} */
    const errors = [];
    const fns = createProfileFunctions({
        guest: memory.guest,
        heap: memory.heap,
        setLastError: code=>errors.push(code),
        files,
    });
    memory.put(SECTION, 's');
    memory.put(KEY, 'key');
    memory.put(FILE, 'C:\\WORK\\winetest.ini');
    memory.put(VALUE, 'abacus');

    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 7, FILE]), 0,
        'nothing there yet');
    assert.equal(errors.at(-1), ERROR_BAD_LENGTH);
    assert.equal(fns.WritePrivateProfileStructA.handler([SECTION, KEY, VALUE, 7, FILE]), 1);
    assert.equal(files.text('C:\\WORK\\winetest.ini'), '[s]\r\nkey=616261637573006F\r\n');

    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 6, FILE]), 0);
    assert.equal(errors.at(-1), ERROR_BAD_LENGTH);
    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 8, FILE]), 0);
    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 7, FILE]), 1);
    assert.equal(memory.guest.cstr(OUT, 16), 'abacus');

    memory.put(DEFAULT, '636163747573006F');
    fns.WritePrivateProfileStringA.handler([SECTION, KEY, DEFAULT, FILE]);
    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 7, FILE]), 0,
        'the checksum is not cactus\'s');
    assert.equal(errors.at(-1), ERROR_INVALID_DATA);
    memory.put(DEFAULT, '6361637475730083');
    fns.WritePrivateProfileStringA.handler([SECTION, KEY, DEFAULT, FILE]);
    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 7, FILE]), 1,
        'lower or upper case alike');
    assert.equal(memory.guest.cstr(OUT, 16), 'cactus');
    memory.put(DEFAULT, '636163747573008Q');
    fns.WritePrivateProfileStringA.handler([SECTION, KEY, DEFAULT, FILE]);
    assert.equal(fns.GetPrivateProfileStructA.handler([SECTION, KEY, OUT, 7, FILE]), 0);
    assert.equal(errors.at(-1), ERROR_INVALID_DATA);

    assert.equal(fns.WritePrivateProfileStructA.handler([SECTION, KEY, 0, 7, FILE]), 1,
        'no structure removes the key');
    assert.equal(files.text('C:\\WORK\\winetest.ini'), '[s]\r\n');
    assert.equal(argBytesOf(fns.GetPrivateProfileStructA), 20);
    assert.equal(argBytesOf(fns.WritePrivateProfileStructA), 20);
});

test('a section read whole keeps its lines that have no =, as Windows returns them', ()=>{
    // Wine's kernel32 test_profile_sections: section1 comes back as
    // "name1=val1", "name2=", "name3", "name4=val4" -- the bare "name3"
    // included -- and a section of one "=val5" as that line.
    const { memory, files, fns } = setup();
    files.put('C:\\WINDOWS\\TEMP\\list.ini', ['[section1]', 'name1=val1', 'name2=', 'name3',
        'name4=val4', '; a comment', '', '[section3]', '=val5', ''].join('\r\n'));
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\list.ini');
    memory.put(SECTION, 'section1');
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 100, FILE]), 35);
    assert.equal(memory.raw(OUT, 36), 'name1=val1\0name2=\0name3\0name4=val4\0\0');
    memory.put(SECTION, 'section3');
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 100, FILE]), 6);
    assert.equal(memory.raw(OUT, 7), '=val5\0\0');
});

test('a file\'s upper-half bytes are the ANSI page, as a program\'s own strings are', ()=>{
    // 0x80 is the euro sign, 0x99 the trade mark and 0x97 an em dash, both in
    // the file and in the names a program asks for, so a key spelled with them
    // is found, and a value written with them is in the file as those bytes.
    const { memory, files, fns } = setup();
    files.nodes.set('C:\\WINDOWS\\TEMP\\page.ini', Uint8Array.of(
        0x5b, 0x53, 0x99, 0x5d, 0x0d, 0x0a, 0x4b, 0x80, 0x3d, 0x97, 0xe9, 0x0d, 0x0a));
    memory.put(FILE, 'C:\\WINDOWS\\TEMP\\page.ini');
    memory.bytes.set([0x53, 0x99, 0], SECTION);
    memory.bytes.set([0x4b, 0x80, 0], KEY);
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 64, FILE]), 2);
    assert.deepEqual([...memory.bytes.subarray(OUT, OUT + 3)], [0x97, 0xe9, 0]);

    memory.bytes.set([0x99, 0x80, 0], VALUE);
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    assert.deepEqual([.../** @type {Uint8Array} */ (files.nodes.get('C:\\WINDOWS\\TEMP\\page.ini'))],
        [0x5b, 0x53, 0x99, 0x5d, 0x0d, 0x0a, 0x4b, 0x80, 0x3d, 0x99, 0x80, 0x0d, 0x0a]);
});

test('a section written whole replaces every line it had, is added when missing, NULL removes it',
    ()=>{
        const { memory, files, fns } = setup();
        files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
        memory.put(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
        memory.put(SECTION, 'Other');
        memory.put(VALUE, 'First=1\0Second=2\0plain line\0');
        assert.equal(fns.WritePrivateProfileSectionA.handler([SECTION, VALUE, FILE]), 1);
        assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 64, FILE]),
            'First=1\0Second=2\0plain line\0'.length);
        assert.equal(memory.guest.cstr(OUT, 64), 'First=1');
        memory.put(KEY, 'Key');
        assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, 0, OUT, 64, FILE]), 0,
            'the key it had is gone');

        memory.put(SECTION, 'Added');
        memory.put(VALUE, 'A=b\0');
        assert.equal(fns.WritePrivateProfileSectionA.handler([SECTION, VALUE, FILE]), 1);
        assert.ok(files.text('C:\\WINDOWS\\TEMP\\setup.ini').endsWith('[Added]\r\nA=b\r\n'));

        assert.equal(fns.WritePrivateProfileSectionA.handler([SECTION, 0, FILE]), 1);
        assert.ok(!files.text('C:\\WINDOWS\\TEMP\\setup.ini').includes('[Added]'));
        assert.equal(argBytesOf(fns.WritePrivateProfileSectionA), 12);
    });

test('WritePrivateProfileStringW writes what the A call writes, read from UTF-16', ()=>{
    const memory = fakeMemory();
    const files = fakeFiles();
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        [...text, '\0'].forEach((unit, index)=>{
            memory.bytes[at + index * 2] = unit.charCodeAt(0) & 0xff;
            memory.bytes[at + index * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
        return at;
    };
    const fns = createProfileFunctions({
        guest: memory.guest,
        heap: memory.heap,
        files,
    });
    assert.equal(argBytesOf(fns.WritePrivateProfileStringW), 16);
    assert.equal(fns.WritePrivateProfileStringW.handler([wide(SECTION, 'Setup'), wide(KEY, 'Path'),
        wide(VALUE, 'C:\\Temp'), wide(FILE, 'C:\\WORK\\w.ini')]), 1);
    assert.equal(files.text('C:\\WORK\\w.ini'), '[Setup]\r\nPath=C:\\Temp\r\n');
    assert.equal(fns.WritePrivateProfileStringW.handler([0, wide(KEY, 'Path'), 0, FILE]), 0,
        'a NULL section is refused');
});

test('the wide reads answer what the A reads answer, in UTF-16 and counted in characters', ()=>{
    const memory = fakeMemory();
    const files = fakeFiles();
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        [...text, '\0'].forEach((unit, index)=>{
            memory.bytes[at + index * 2] = unit.charCodeAt(0) & 0xff;
            memory.bytes[at + index * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
        return at;
    };
    /** @param {number} at @param {number} units */
    const readBack = (at, units)=>String.fromCharCode(
        ...new Uint16Array(memory.bytes.slice(at, at + units * 2).buffer));
    const fns = createProfileFunctions({
        guest: memory.guest,
        heap: memory.heap,
        files,
    });
    files.put('C:\\WINDOWS\\TEMP\\setup.ini', INI);
    files.put('C:\\WINDOWS\\win.ini', '[Fonts]\r\nSize=11\r\n');
    wide(FILE, 'C:\\WINDOWS\\TEMP\\setup.ini');
    wide(SECTION, 'startup');

    assert.equal(argBytesOf(fns.GetPrivateProfileStringW), 24);
    wide(KEY, 'EngineDir');
    assert.equal(fns.GetPrivateProfileStringW.handler([SECTION, KEY, 0, OUT, 64, FILE]), 13);
    assert.equal(readBack(OUT, 14), 'C:\\Temp\\_is12\0');
    assert.equal(fns.GetPrivateProfileStringW.handler([SECTION, KEY, 0, OUT, 4, FILE]), 3,
        'the size is in characters');
    assert.equal(readBack(OUT, 4), 'C:\\\0');

    wide(KEY, 'Missing');
    wide(DEFAULT, 'dflt ');
    assert.equal(fns.GetPrivateProfileStringW.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 4);
    assert.equal(readBack(OUT, 5), 'dflt\0');

    assert.equal(fns.GetPrivateProfileStringW.handler([0, 0, 0, OUT, 64, FILE]),
        'Startup\0Other\0'.length);
    assert.equal(readBack(OUT, 15), 'Startup\0Other\0\0');
    assert.equal(argBytesOf(fns.GetPrivateProfileSectionNamesW), 12);
    assert.equal(fns.GetPrivateProfileSectionNamesW.handler([OUT, 64, FILE]),
        'Startup\0Other\0'.length);
    assert.equal(readBack(OUT, 15), 'Startup\0Other\0\0');

    assert.equal(argBytesOf(fns.GetPrivateProfileSectionW), 16);
    wide(SECTION, 'Other');
    assert.equal(fns.GetPrivateProfileSectionW.handler([SECTION, OUT, 64, FILE]),
        'Key=Value\0'.length);
    assert.equal(readBack(OUT, 11), 'Key=Value\0\0');

    assert.equal(argBytesOf(fns.WritePrivateProfileSectionW), 12);
    wide(SECTION, 'Added');
    const LIST = wide(DEFAULT, 'A=1\0B=2\0');
    assert.equal(fns.WritePrivateProfileSectionW.handler([SECTION, LIST, FILE]), 1);
    assert.equal(fns.GetPrivateProfileSectionW.handler([SECTION, OUT, 64, FILE]),
        'A=1\0B=2\0'.length);
    assert.equal(readBack(OUT, 9), 'A=1\0B=2\0\0');
    wide(SECTION, 'startup');

    assert.equal(argBytesOf(fns.GetPrivateProfileIntW), 16);
    wide(KEY, 'FolderCount');
    assert.equal(fns.GetPrivateProfileIntW.handler([SECTION, KEY, 7, FILE]), 2);
    wide(KEY, 'Missing');
    assert.equal(fns.GetPrivateProfileIntW.handler([SECTION, KEY, 7, FILE]), 7);

    assert.equal(argBytesOf(fns.GetProfileIntW), 12);
    wide(SECTION, 'Fonts');
    wide(KEY, 'size');
    assert.equal(fns.GetProfileIntW.handler([SECTION, KEY, 9]), 11, 'win.ini, by a fixed name');
});

test('win.ini read and written in UTF-16 is the file the A calls read and write', ()=>{
    const memory = fakeMemory();
    const files = fakeFiles();
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        [...text, '\0'].forEach((unit, index)=>{
            memory.bytes[at + index * 2] = unit.charCodeAt(0) & 0xff;
            memory.bytes[at + index * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
        return at;
    };
    /** @param {number} at @param {number} units */
    const readBack = (at, units)=>String.fromCharCode(
        ...new Uint16Array(memory.bytes.slice(at, at + units * 2).buffer));
    const fns = createProfileFunctions({
        guest: memory.guest,
        heap: memory.heap,
        files,
    });
    assert.equal(argBytesOf(fns.WriteProfileStringW), 12);
    assert.equal(argBytesOf(fns.GetProfileStringW), 20);

    assert.equal(fns.WriteProfileStringW.handler([wide(SECTION, 'Desktop'),
        wide(KEY, 'Wallpaper'), wide(VALUE, 'C:\\WINDOWS\\Bliss.bmp')]), 1);
    assert.equal(files.text('C:\\WINDOWS\\win.ini'),
        '[Desktop]\r\nWallpaper=C:\\WINDOWS\\Bliss.bmp\r\n');
    memory.put(SECTION, 'desktop');
    memory.put(KEY, 'WALLPAPER');
    assert.equal(fns.GetProfileStringA.handler([SECTION, KEY, 0, OUT, 64]), 20,
        'what the W call wrote, the A call reads');
    assert.equal(memory.guest.cstr(OUT, 64), 'C:\\WINDOWS\\Bliss.bmp');

    wide(SECTION, 'DESKTOP');
    wide(KEY, 'wallpaper');
    assert.equal(fns.GetProfileStringW.handler([SECTION, KEY, 0, OUT, 64]), 20);
    assert.equal(readBack(OUT, 21), 'C:\\WINDOWS\\Bliss.bmp\0');
    assert.equal(fns.GetProfileStringW.handler([SECTION, KEY, 0, OUT, 4]), 3,
        'the size is in characters, the value cut one short');
    assert.equal(readBack(OUT, 4), 'C:\\\0');
    wide(KEY, 'Missing');
    wide(DEFAULT, 'none  ');
    assert.equal(fns.GetProfileStringW.handler([SECTION, KEY, DEFAULT, OUT, 64]), 4,
        'the default, its trailing blanks taken off');
    assert.equal(readBack(OUT, 5), 'none\0');
    assert.equal(fns.GetProfileStringW.handler([SECTION, 0, 0, OUT, 64]), 'Wallpaper\0'.length,
        'a NULL key lists the section\'s keys');
    assert.equal(readBack(OUT, 11), 'Wallpaper\0\0');

    wide(KEY, 'Wallpaper');
    assert.equal(fns.WriteProfileStringW.handler([SECTION, KEY, 0]), 1, 'a NULL string removes');
    assert.equal(files.text('C:\\WINDOWS\\win.ini'), '[Desktop]\r\n');
    assert.equal(fns.WriteProfileStringW.handler([SECTION, 0, 0]), 1, 'a NULL key removes all');
    assert.equal(files.text('C:\\WINDOWS\\win.ini'), '');
    assert.equal(fns.WriteProfileStringW.handler([0, KEY, VALUE]), 0, 'a NULL section is refused');
});

test('the win.ini section calls are the private ones on win.ini, in both widths', ()=>{
    const memory = fakeMemory();
    const files = fakeFiles();
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        [...text].forEach((unit, index)=>{
            memory.bytes[at + index * 2] = unit.charCodeAt(0) & 0xff;
            memory.bytes[at + index * 2 + 1] = unit.charCodeAt(0) >> 8;
        });
        return at;
    };
    const fns = createProfileFunctions({
        guest: memory.guest,
        heap: memory.heap,
        files,
    });
    assert.deepEqual([argBytesOf(fns.GetProfileSectionA), argBytesOf(fns.GetProfileSectionW),
        argBytesOf(fns.WriteProfileSectionA), argBytesOf(fns.WriteProfileSectionW)], [12, 12, 8,
        8]);

    memory.put(SECTION, 'Fonts');
    memory.put(VALUE, 'Arial=arial.ttf');
    memory.put(VALUE + 16, 'Plain');
    memory.bytes[VALUE + 22] = 0;
    assert.equal(fns.WriteProfileSectionA.handler([SECTION, VALUE]), 1);
    assert.equal(files.text('C:\\WINDOWS\\win.ini'), '[Fonts]\r\nArial=arial.ttf\r\nPlain\r\n');

    assert.equal(fns.GetProfileSectionA.handler([SECTION, OUT, 64]), 22);
    assert.equal(memory.raw(OUT, 23), 'Arial=arial.ttf\0Plain\0\0');
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT + 0x80, 64,
        memory.put(FILE, 'win.ini')]), 22, 'the same file the private call finds by its name');

    memory.bytes.fill(0, SECTION, SECTION + 0x40);
    wide(SECTION, 'fonts');
    assert.equal(fns.GetProfileSectionW.handler([SECTION, OUT, 64]), 22,
        'counted in characters, the section found folded');
    assert.equal(String.fromCharCode(...new Uint16Array(memory.bytes.slice(OUT, OUT + 46)
        .buffer)), 'Arial=arial.ttf\0Plain\0\0');

    memory.bytes.fill(0, VALUE, VALUE + 0x80);
    wide(VALUE, 'Only=one');
    assert.equal(fns.WriteProfileSectionW.handler([SECTION, VALUE]), 1);
    assert.equal(files.text('C:\\WINDOWS\\win.ini'), '[fonts]\r\nOnly=one\r\n',
        'the section replaced whole');
    assert.equal(fns.WriteProfileSectionA.handler([memory.put(SECTION, 'fonts'), 0]), 1);
    assert.equal(files.text('C:\\WINDOWS\\win.ini'), '', 'a NULL list removes it');
    assert.equal(fns.GetProfileSectionA.handler([SECTION, OUT, 64]), 0);
});

test('a file that begins with a byte order mark is read in its encoding and written back in it',
    ()=>{
    // Windows reads a profile in UTF-16 (either order) or UTF-8 when the file
    // says so with its mark, and a write keeps the file as it was (Wine's
    // profile tests): the .NET Framework 3.5 setup keeps its setup.sdb in
    // UTF-16, and read as ANSI it ended at its first zero byte, empty.
        const { memory, files, fns } = setup();
        /** @param {string} text */
        const utf16le = text=>Uint8Array.from([0xff, 0xfe,
            ...[...text].flatMap(character=>[character.charCodeAt(0) & 0xff,
                character.charCodeAt(0) >> 8])]);
        /** @param {string} text */
        const utf16be = text=>Uint8Array.from([0xfe, 0xff,
            ...[...text].flatMap(character=>[character.charCodeAt(0) >> 8,
                character.charCodeAt(0) & 0xff])]);
        files.nodes.set('C:\\setup.sdb',
            utf16le('[Product Information]\r\nNullString=\u00e9t\u00e9\r\n'));
        files.nodes.set('C:\\big.ini', utf16be('[S]\r\nK=Big\r\n'));
        files.nodes.set('C:\\eight.ini',
            Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('[S]\r\nK=Eight\r\n')]));
        memory.put(SECTION, 'Product Information');
        memory.put(KEY, 'NullString');
        memory.put(DEFAULT, '');
        memory.put(FILE, 'C:\\setup.sdb');
        assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]),
            3);
        assert.equal(decodeAnsi(memory.bytes.subarray(OUT, OUT + 3)), '\u00e9t\u00e9');
        memory.put(SECTION, 'S');
        memory.put(KEY, 'K');
        for (const [file, value] of [['C:\\big.ini', 'Big'], ['C:\\eight.ini', 'Eight']])
        {
            memory.put(FILE, file);
            assert.equal(fns.GetPrivateProfileStringA.handler(
                [SECTION, KEY, DEFAULT, OUT, 64, FILE]), value.length, file);
            assert.equal(memory.guest.cstr(OUT, 64), value, file);
        }

        memory.put(FILE, 'C:\\setup.sdb');
        memory.put(SECTION, 'Product Information');
        memory.put(KEY, 'Added');
        memory.put(VALUE, 'yes');
        assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
        assert.deepEqual([...files.nodes.get('C:\\setup.sdb') ?? []],
            [...utf16le('[Product Information]\r\nNullString=\u00e9t\u00e9\r\nAdded=yes\r\n')],
            'still UTF-16, its mark first');
    });

test('a line ends at a bare CR as at CRLF or LF', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WORK\\CR.INI', '[one]\rname1=val1\rname2="val2"\r[two]\r');
    memory.put(FILE, 'C:\\WORK\\CR.INI');
    memory.put(SECTION, 'one');
    memory.put(KEY, 'name2');
    memory.put(DEFAULT, 'default');
    assert.equal(fns.GetPrivateProfileStringA.handler([SECTION, KEY, DEFAULT, OUT, 64, FILE]), 4);
    assert.equal(memory.guest.cstr(OUT, 64), 'val2');
    assert.equal(fns.GetPrivateProfileSectionNamesA.handler([OUT, 64, FILE]), 8);
    assert.equal(memory.raw(OUT, 9), 'one\0two\0\0');
});

test('the section names fit only with a character to spare; a list that fits exactly is cut', ()=>{
    const { memory, files, fns } = setup();
    files.put('C:\\WORK\\S.INI', '[ section1 ]\r\n[section2]\r\n[section3]\r\n');
    memory.put(FILE, 'C:\\WORK\\S.INI');
    assert.equal(fns.GetPrivateProfileSectionNamesA.handler([OUT, 29, FILE]), 27);
    assert.equal(fns.GetPrivateProfileSectionNamesA.handler([OUT, 28, FILE]), 26);
    assert.equal(fns.GetPrivateProfileSectionNamesA.handler([OUT, 27, FILE]), 25);
});

test('GetPrivateProfileSection refuses a missing name, buffer or file, and clears the error'
    + ' when it reads', ()=>{
    const { memory, files, fns, errors } = setup();
    files.put('C:\\WORK\\T.INI', '[section1]\r\nname1=val1\r\nname3\r\n[section2]\r\n');
    memory.put(FILE, 'C:\\WORK\\T.INI');
    memory.put(SECTION, 'section1');
    assert.equal(fns.GetPrivateProfileSectionA.handler([0, OUT, 64, FILE]), 0);
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, 0, 0, FILE]), 0);
    assert.deepEqual(errors, [87, 87], 'ERROR_INVALID_PARAMETER');
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 64, 0]), 0);
    assert.equal(errors.at(-1), 2, 'no file named is ERROR_FILE_NOT_FOUND');
    assert.equal(fns.GetPrivateProfileSectionA.handler([SECTION, OUT, 64, FILE]), 17);
    assert.equal(memory.raw(OUT, 18), 'name1=val1\0name3\0\0');
    assert.equal(errors.at(-1), 0);
});

test('a write that changes nothing still leaves the file; a NULL section writes nothing', ()=>{
    const { memory, files, fns, errors } = setup();
    memory.put(FILE, 'C:\\WORK\\NEW.INI');
    memory.put(SECTION, 'App');
    memory.put(VALUE, 'string');
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, 0, VALUE, FILE]), 1);
    assert.equal(files.text('C:\\WORK\\NEW.INI'), '', 'made, and empty');
    files.nodes.delete('C:\\WORK\\NEW.INI');
    memory.put(KEY, 'key');
    assert.equal(fns.WritePrivateProfileStringA.handler([0, KEY, VALUE, FILE]), 0);
    assert.equal(errors.at(-1), 2);
    assert.equal(files.stat('C:\\WORK\\NEW.INI'), null);
});

test('the file is opened sharing reads and writes, and a refused open says why', ()=>{
    const { memory, files, fns, errors } = setup();
    /** @type {any[]} */
    const modes = [];
    let refuse = false;
    const open = files.open;
    Object.assign(files, {
        /** @param {string} path @param {any} mode */
        open: (path, mode)=>{
            modes.push(mode);
            return refuse ? null : open(path, mode);
        },
        refusal: ()=>(refuse ? 'SHARING_VIOLATION' : null),
    });
    files.put('C:\\WORK\\H.INI', '[s]\r\nk=1\r\n');
    memory.put(FILE, 'C:\\WORK\\H.INI');
    memory.put(SECTION, 's');
    memory.put(KEY, 'k');
    memory.put(VALUE, '2');
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 1);
    assert.ok(modes.every(mode=>mode.shareRead && mode.shareWrite));
    assert.ok(modes.some(mode=>mode.write && mode.read));

    refuse = true;
    assert.equal(fns.WritePrivateProfileStringA.handler([SECTION, KEY, VALUE, FILE]), 0);
    assert.equal(errors.at(-1), 32, 'ERROR_SHARING_VIOLATION');
    assert.equal(fns.GetPrivateProfileIntA.handler([SECTION, KEY, 7, FILE]), 7,
        'a read it refuses answers as for no file');
});
