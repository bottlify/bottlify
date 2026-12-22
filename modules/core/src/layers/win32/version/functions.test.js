/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, readIntoPieces } from '../common/guest.fixture.js';
import { createVersionFunctions, systemVersionResource } from './functions.js';
import { WINDOWS_VERSIONS } from '../kernel32/versions.js';
import { HKEY_LOCAL_MACHINE, createHive } from '../advapi32/registry.js';
import { argBytesOf } from '../../../system/signature.js';

/**
 * Builds a VS_VERSIONINFO block by hand.
 *
 * Every node is a length, a value length, a type, a UTF-16 key, then the value
 * and the children, each padded up to the next dword. The padding is what a
 * reader gets wrong, so the builder puts it in rather than assuming it away.
 */
/**
 * @param {string} key
 * @param {{ value?: Uint8Array, text?: string | null, children?: Uint8Array[] }} [parts]
 */
function node(key, parts = {}){
    const { value = new Uint8Array(0), text = null, children = [] } = parts;
    const keyBytes = [...key]
        .flatMap(character=>[character.charCodeAt(0) & 0xff, character.charCodeAt(0) >> 8])
        .concat([0, 0]);

    const body = text === null
        ? [...value]
        : [...text].flatMap(c=>[c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8])
            .concat([0, 0]);
    const valueLength = text === null ? body.length : body.length / 2;

    const beforeValue = 6 + keyBytes.length;
    const pad = (beforeValue + 3 & ~3) - beforeValue;
    const afterValue = beforeValue + pad + body.length;
    const childPad = (afterValue + 3 & ~3) - afterValue;

    const kids = children.flatMap(child=>[...child]);
    const length = afterValue + childPad + kids.length;

    return new Uint8Array([
        length & 0xff, length >> 8 & 0xff,
        valueLength & 0xff, valueLength >> 8 & 0xff,
        text === null ? 0 : 1, 0,
        ...keyBytes,
        ...new Array(pad).fill(0),
        ...body,
        ...new Array(childPad).fill(0),
        ...kids,
    ]);
}

/**
 * VS_FIXEDFILEINFO, with trailing bytes the node counts and the query must not.
 *
 * Real blocks do carry a value longer than the structure, and a query that
 * reported the node's own length would hand the caller more than it can copy.
 */
function fixedInfo(){
    const bytes = new Uint8Array(64);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0xfeef04bd, true);
    view.setUint32(8, 1 << 16 | 26, true); // dwFileVersionMS
    view.setUint32(12, 0, true);
    return bytes;
}

function block(){
    return node('VS_VERSION_INFO', {
        value: fixedInfo(),
        children: [
            node('StringFileInfo', {
                children: [node('040904b0', {
                    children: [
                        node('ProductName', { text: 'A Program' }),
                        node('FileVersion', {
                            text: '1.26',
                            // Unusual but legal, and the only shape in which
                            // "characters, not bytes" decides where to look.
                            children: [node('Nested', { text: 'here' })],
                        }),
                    ],
                })],
            }),
            node('VarFileInfo', {
                children: [node('Translation', {
                    value: new Uint8Array([0x09, 0x04, 0xb0, 0x04]),
                })],
            }),
        ],
    });
}

/** @param {Uint8Array | null} resource @param {4 | 8} [pointerSize] */
function machine(resource = block(), pointerSize = 4){
    const memory = new Uint8Array(0x2000);
    const host = {
        guest: guestOver(memory, pointerSize),
        setLastError: ()=>{},
        versionInfo: ()=>resource,
    };
    /** @param {number} at @param {string} text */
    const putString = (at, text)=>{
        memory.set(new Uint8Array([...text].map(c=>c.charCodeAt(0)).concat([0])), at);
    };
    /** @param {number} at @param {string} text */
    const putWide = (at, text)=>{
        memory.set(new Uint8Array([...text].flatMap(c=>[c.charCodeAt(0) & 0xff,
            c.charCodeAt(0) >> 8]).concat([0, 0])), at);
    };
    /** @param {number} at */
    const readString = at=>{
        let text = '';
        for (let step = at; memory[step] !== 0; step++)
        {
            text += String.fromCharCode(memory[step]);
        }
        return text;
    };
    const get32 = (/** @type {number} */ at)=>(memory[at] | memory[at + 1] << 8
        | memory[at + 2] << 16 | memory[at + 3] << 24) >>> 0;
    return { memory, host, putString, putWide, readString, get32,
        version: /** @type {any} */ (createVersionFunctions(host)) };
}

/** What GetFileVersionInfoSize answers: the block, a mark, and half again for ANSI. */
const ROOMY = block().length + 4 + Math.ceil(block().length / 2);

test('the size reported is the resource and room for its ANSI answers, and zero for none', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    assert.equal(m.version.GetFileVersionInfoSizeA.handler([0x10, 0x20]), ROOMY);
    assert.equal(m.get32(0x20), 0, 'the handle is documented as zero, and written');

    const empty = machine(null);
    empty.putString(0x10, 'C:\\thing.exe');
    assert.equal(empty.version.GetFileVersionInfoSizeA.handler([0x10, 0]), 0,
        'a file with no version information is ordinary, not an error');
});

test('GetFileVersionInfoSizeA tells a missing file from one with no version resource', ()=>{
    const memory = new Uint8Array(0x2000);
    /** @param {number} at @param {string} text */
    const put = (at, text)=>memory.set(
        new Uint8Array([...text].map(c=>c.charCodeAt(0)).concat([0])), at);
    const files = /** @type {any} */ (fakeFiles());
    files.nodes.set('C:\\present.exe', Uint8Array.from([1]));
    /** @type {number[]} */
    const errors = [];
    const host = {
        guest: guestOver(memory),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        files,
    };
    const version = /** @type {any} */ (createVersionFunctions(host));

    put(0x10, 'C:\\missing.exe');
    assert.equal(version.GetFileVersionInfoSizeA.handler([0x10, 0]), 0);
    assert.deepEqual(errors, [2], 'ERROR_FILE_NOT_FOUND: the file itself is not there');

    errors.length = 0;
    put(0x10, 'C:\\present.exe');
    assert.equal(version.GetFileVersionInfoSizeA.handler([0x10, 0]), 0);
    assert.deepEqual(errors, [1812],
        'ERROR_RESOURCE_DATA_NOT_FOUND: present, but carries no version resource');

    // A library the engine answers for stands in the system folder as a file of an image
    // with no version block (A41): it is told the system's version all the same.
    errors.length = 0;
    files.nodes.set('C:\\WINDOWS\\system32\\d3dcompiler_47.dll', Uint8Array.from([1]));
    const standing = /** @type {any} */ (createVersionFunctions({ ...host,
        systemLibrary: (/** @type {string} */ name)=>name.toLowerCase() === 'd3dcompiler_47.dll' }));
    put(0x10, 'C:\\WINDOWS\\system32\\d3dcompiler_47.dll');
    assert.ok(standing.GetFileVersionInfoSizeA.handler([0x10, 0]) > 0, 'a version block');
    assert.deepEqual(errors, [], 'and no error');

    // Wine's info test: NULL and "" name no file, and the handle is still zeroed.
    errors.length = 0;
    memory.set([0x55, 0x55, 0x55, 0x55], 0x40);
    put(0x10, '');
    assert.equal(version.GetFileVersionInfoSizeA.handler([0, 0x40]), 0);
    assert.equal(version.GetFileVersionInfoSizeA.handler([0x10, 0]), 0);
    assert.deepEqual(errors, [3, 3], 'ERROR_PATH_NOT_FOUND');
    assert.deepEqual([...memory.subarray(0x40, 0x44)], [0, 0, 0, 0]);
});

test('a version asked of a file whose bytes are still coming is answered once they are, and '
    + 'an error then is the asking thread\'s', async()=>{
    const m = machine();
    /** @type {(value: any) => void} */
    let resolve = ()=>{};
    m.host.versionInfo = /** @type {any} */ (()=>new Promise(done=>{
        resolve = done;
    }));
    let on = 'asker';
    /** @type {[unknown, number][]} */
    const errors = [];
    Object.assign(m.host, {
        currentThread: ()=>on,
        setLastErrorFor: (/** @type {unknown} */ thread, /** @type {number} */ code)=>
            errors.push([thread, code]),
    });
    m.version = /** @type {any} */ (createVersionFunctions(m.host));
    m.putString(0x10, 'C:\\thing.exe');
    const size = m.version.GetFileVersionInfoSizeA.handler([0x10, 0]);
    assert.equal(typeof size?.then, 'function', 'the call waits for the bytes');
    resolve(block());
    assert.equal(await size, ROOMY);

    const copied = m.version.GetFileVersionInfoA.handler([0x10, 0, 8, 0x100]);
    on = 'somebody else';
    resolve(block());
    assert.equal(await copied, 0, 'a buffer short of the block is refused');
    assert.deepEqual(errors, [['asker', 1813]], 'ERROR_RESOURCE_TYPE_NOT_FOUND, for the asker');
});

test('a system library the engine answers for has the version of the system it belongs to',
    ()=>{
        // info.c: GetFileVersionInfoSizeA("kernel32.dll") is not zero, and a
        // block copied from it answers the root and the translation. Here
        // kernel32 is a table, not a file, and so is DirectX's ddraw -- which
        // carries XP's build, DirectX being part of XP.
        const memory = new Uint8Array(0x4000);
        /** @type {number[]} */
        const errors = [];
        const files = /** @type {any} */ (fakeFiles());
        const view = new DataView(memory.buffer);
        const version = /** @type {any} */ (createVersionFunctions({
            guest: guestOver(memory),
            setLastError: code=>errors.push(code),
            versionInfo: ()=>null,
            files,
            systemLibrary: name=>['kernel32.dll', 'ddraw.dll', 'dsetup.dll']
                .includes(name.toLowerCase()),
        }));
        /** @param {string} path @param {number} [at] */
        const put = (path, at = 0x10)=>{
            memory.set([...path].map(c=>c.charCodeAt(0)).concat([0]), at);
            return at;
        };
        /** @param {string} query */
        const ask = query=>{
            assert.equal(version.VerQueryValueA.handler([0x400, put(query, 0x300), 0x30, 0x34]), 1,
                query);
            return { at: view.getUint32(0x30, true), size: view.getUint32(0x34, true) };
        };
        /** @param {number} at */
        const text = at=>String.fromCharCode(...memory.subarray(at, memory.indexOf(0, at)));

        for (const [path, ms, ls, spelled] of /** @type {[string, number, number, string][]} */ ([
            ['kernel32.dll', 5 << 16 | 1, 2600 << 16 | 0, '5.1.2600.0'],
            ['KERNEL32', 5 << 16 | 1, 2600 << 16 | 0, '5.1.2600.0'],
            // DirectX is XP's own, and its files are at the system's build.
            ['C:\\WINDOWS\\system32\\ddraw.dll', 5 << 16 | 3, 2600 << 16 | 5512, '5.3.2600.5512'],
            // DirectX's setup library ships with the runtime and carries its version.
            ['dsetup.dll', 4 << 16 | 9, 0 << 16 | 904, '4.09.00.0904'],
            // The 16-bit USER every 32-bit Windows keeps, which a setup reads
            // the system's language from.
            ['C:\\WINDOWS\\system32\\user.exe', 5 << 16 | 1, 2600 << 16 | 0, '5.1.2600.0'],
            // The display driver the adapter names, at the version its
            // identifier reports: a program reads one from the other.
            ['C:\\WINDOWS\\system32\\bottlifyumd.dll', 1 << 16 | 0, 0, '1.0.0.0'],
        ]))
        {
            const size = version.GetFileVersionInfoSizeA.handler([put(path), 0]);
            assert.ok(size > 0, `${path} has version information`);
            assert.equal(version.GetFileVersionInfoA.handler([put(path), 0, size, 0x400]), 1);
            const root = ask('\\');
            assert.equal(root.size, 52);
            assert.equal(view.getUint32(root.at, true), 0xfeef04bd);
            const fileVersion = [8, 12].map(offset=>view.getUint32(root.at + offset, true));
            assert.deepEqual(fileVersion, [ms, ls], path);
            const translation = ask('\\VarFileInfo\\Translation');
            assert.equal(view.getUint32(translation.at, true), 0x04b00409, 'US English, UTF-16');
            assert.equal(text(ask('\\StringFileInfo\\040904b0\\FileVersion').at), spelled);
        }
        assert.deepEqual(errors, [], 'no error on the way');

        assert.equal(version.GetFileVersionInfoSizeA.handler([put('C:\\Game\\ddraw.dll'), 0]), 0,
            'not where the system keeps it');
        assert.equal(version.GetFileVersionInfoSizeA.handler([put('notalibrary.dll'), 0]), 0);
        assert.deepEqual(errors, [2, 2], 'ERROR_FILE_NOT_FOUND, as for any file not there');
    });

test('a system library carries the version of the Windows the machine is', ()=>{
    // The file's own version, which is the truth even where GetVersionEx is
    // told to answer an older Windows.
    for (const windows of Object.values(WINDOWS_VERSIONS))
    {
        const memory = new Uint8Array(0x4000);
        const view = new DataView(memory.buffer);
        const version = /** @type {any} */ (createVersionFunctions({
            guest: guestOver(memory),
            setLastError: ()=>{},
            versionInfo: ()=>null,
            files: /** @type {any} */ (fakeFiles()),
            systemLibrary: name=>name.toLowerCase() === 'kernel32.dll',
            windows,
        }));
        memory.set([...'kernel32.dll'].map(c=>c.charCodeAt(0)).concat([0]), 0x10);
        memory.set([...'\\'].map(c=>c.charCodeAt(0)).concat([0]), 0x20);
        const size = version.GetFileVersionInfoSizeA.handler([0x10, 0]);
        assert.equal(version.GetFileVersionInfoA.handler([0x10, 0, size, 0x400]), 1);
        assert.equal(version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
        const root = view.getUint32(0x30, true);
        assert.deepEqual([8, 12].map(offset=>view.getUint32(root + offset, true)),
            [(windows.major << 16 | windows.minor) >>> 0, windows.build << 16 >>> 0], windows.name);
    }
});

test('the block is copied whole, and a short buffer is refused', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    const size = block().length;

    assert.equal(m.version.GetFileVersionInfoA.handler([0x10, 0, size - 1, 0x400]), 0);
    assert.equal(m.version.GetFileVersionInfoA.handler([0x10, 0, size, 0x400]), 1);
    assert.deepEqual(m.memory.slice(0x400, 0x400 + size), block());
});

test('the root query answers with the fixed information, at its own size', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, block().length, 0x400]);
    m.putString(0x20, '\\');

    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 52, 'always the structure size, not the node value');
    // The pointer is into the caller's own block, not a copy.
    const at = m.get32(0x30);
    assert.ok(at > 0x400 && at < 0x400 + block().length);
    assert.equal(m.get32(at), 0xfeef04bd, 'and it lands on the signature');
    assert.equal(m.get32(at + 8), 1 << 16 | 26);
});

test('a string is found down the tree, in ANSI, and its length is in characters', ()=>{
    // wValueLength counts bytes for a binary value and characters for a text
    // one. A reader that treats them alike halves or doubles every string.
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, ROOMY, 0x400]);
    const before = m.memory.slice(0x400, 0x400 + block().length);
    m.putString(0x20, '\\StringFileInfo\\040904b0\\FileVersion');

    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 5, '"1.26" and its terminator, in characters');
    const at = m.get32(0x30);
    assert.equal(m.readString(at), '1.26', 'a string an A caller can print');
    assert.ok(at >= 0x400 + block().length && at < 0x400 + ROOMY,
        'in the room behind the block');
    assert.deepEqual(m.memory.slice(0x400, 0x400 + block().length), before,
        'which is left as it was, for the next query to walk');

    m.putString(0x20, '\\StringFileInfo\\040904b0\\ProductName');
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x40, 0x44]), 1);
    assert.equal(m.readString(m.get32(0x40)), 'A Program');
    assert.equal(m.readString(at), '1.26', 'and one answer does not overwrite another');
});

test('a block copied into only its own size is answered in ANSI in place', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, block().length, 0x400]);
    m.putString(0x20, '\\StringFileInfo\\040904b0\\ProductName');

    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    const at = m.get32(0x30);
    assert.ok(at > 0x400 && at < 0x400 + block().length);
    assert.equal(m.readString(at), 'A Program');
    assert.equal(m.memory[0x400 + block().length], 0, 'nothing is written past the caller\'s room');
});

test('the W spellings name the file and the path in UTF-16 and answer in it', ()=>{
    const m = machine();
    m.putWide(0x100, 'C:\\thing.exe');
    assert.equal(m.version.GetFileVersionInfoSizeW.handler([0x100, 0]), ROOMY);
    assert.equal(m.version.GetFileVersionInfoW.handler([0x100, 0, ROOMY, 0x400]), 1);
    m.putWide(0x200, '\\StringFileInfo\\040904b0\\FileVersion');

    assert.equal(m.version.VerQueryValueW.handler([0x400, 0x200, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 5);
    const at = m.get32(0x30);
    assert.equal(m.host.guest.wstr(at), '1.26');
    assert.ok(at < 0x400 + block().length, 'the block\'s own string, where it lies');
    assert.equal(argBytesOf(m.version.VerQueryValueW), 16);
    assert.equal(argBytesOf(m.version.GetFileVersionInfoW), 16);
    assert.equal(argBytesOf(m.version.GetFileVersionInfoSizeW), 8);
});

test('the translation is a binary value, counted in bytes', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, block().length, 0x400]);
    m.putString(0x20, '\\VarFileInfo\\Translation');

    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 4, 'four bytes, not four characters');
});

test('a child of a text node is found past its characters, not its bytes', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, block().length, 0x400]);
    m.putString(0x20, '\\StringFileInfo\\040904b0\\FileVersion\\Nested');

    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 5, '"here" and its terminator');
});

test('a query for something that is not there fails rather than guessing', ()=>{
    const m = machine();
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, block().length, 0x400]);
    m.putString(0x20, '\\StringFileInfo\\040904b0\\CompanyName');

    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 0);
});


/** A minimal filesystem: a flat map of full path to bytes. */
function fakeFiles(){
    /** @type {Map<string, Uint8Array>} */
    const nodes = new Map();
    return {
        nodes,
        /** @param {string} path */
        stat: path=>(nodes.has(path)
            ? { exists: true, isDirectory: false, size: /** @type {any} */ (nodes.get(path)).length }
            : null),
        /** @param {string} path @param {import('../kernel32/files.js').OpenMode} mode */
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
        /** @param {{ path: string }} handle @param {number} offset @param {number} length */
        read(handle, offset, length){
            assert.ok(length <= 0x10000, `a read of ${length} bytes: the file read whole`);
            return /** @type {any} */ (nodes.get(handle.path)).slice(offset, offset + length);
        },
        readInto: readIntoPieces((/** @type {{ path: string }} */ handle)=>
            /** @type {Uint8Array} */ (nodes.get(handle.path))),
        /** @param {{ path: string }} handle @param {number} offset @param {Uint8Array} bytes */
        write(handle, offset, bytes){
            const held = /** @type {Uint8Array} */ (nodes.get(handle.path));
            const grown = new Uint8Array(Math.max(held.length, offset + bytes.length));
            grown.set(held);
            grown.set(bytes, offset);
            nodes.set(handle.path, grown);
            return bytes.length;
        },
        close(){},
    };
}

test('VerFindFileA recommends the program directory, and reports a copy that lives elsewhere', ()=>{
    const memory = new Uint8Array(0x2000);
    /** @param {number} at @param {string} text */
    const put = (at, text)=>memory.set(
        new Uint8Array([...text].map(c=>c.charCodeAt(0)).concat([0])), at);
    /** @param {number} at */
    const readAt = at=>{
        let text = '';
        for (; memory[at] !== 0; at++)
        {
            text += String.fromCharCode(memory[at]);
        }
        return text;
    };
    const files = /** @type {any} */ (fakeFiles());
    const host = {
        guest: guestOver(memory),
        setLastError: ()=>{},
        files,
    };
    const version = /** @type {any} */ (createVersionFunctions(host));
    put(0x10, 'Game.dll');
    put(0x30, 'C:\\WINDOWS');
    put(0x50, 'C:\\Games\\Doom');
    const CUR = 0x400;
    const CURLEN = 0x500;
    const DEST = 0x600;
    const DESTLEN = 0x700;
    memory.set(new Uint8Array([0x04, 1, 0, 0]), CURLEN);
    memory.set(new Uint8Array([0x04, 1, 0, 0]), DESTLEN);

    // A fresh install: no copy anywhere, so the current directory is empty -
    // and that it is not the destination is VFF_CURNEDEST, as Windows answers
    // Wine's install test for a file that does not exist.
    assert.equal(
        version.VerFindFileA.handler([0, 0x10, 0x30, 0x50, CUR, CURLEN, DEST, DESTLEN]), 1);
    assert.equal(readAt(DEST), 'C:\\Games\\Doom');
    assert.equal(readAt(CUR), '');
    assert.equal(memory[CURLEN], 1, 'the terminator alone');
    assert.equal(memory[DESTLEN], 'C:\\Games\\Doom'.length + 1);

    // A shared file goes to the system directory; a copy in the Windows
    // directory is reported as living somewhere other than the destination.
    files.nodes.set('C:\\WINDOWS\\Game.dll', Uint8Array.from([1]));
    const VFFF_ISSHAREDFILE = 1;
    // The lengths are in/out: the first call left the sizes it needed there.
    memory.set(new Uint8Array([0x04, 1, 0, 0]), CURLEN);
    memory.set(new Uint8Array([0x04, 1, 0, 0]), DESTLEN);
    assert.equal(version.VerFindFileA.handler(
        [VFFF_ISSHAREDFILE, 0x10, 0x30, 0x50, CUR, CURLEN, DEST, DESTLEN]), 1, 'VFF_CURNEDEST');
    assert.equal(readAt(DEST), 'C:\\WINDOWS\\system32');
    assert.equal(readAt(CUR), 'C:\\WINDOWS');

    // A buffer too short is told the length it needed, and given what fits;
    // a file not shared is found in the Windows directory too, in OpenFile's
    // order, which is not its destination.
    memory.set(new Uint8Array([4, 0, 0, 0]), DESTLEN);
    assert.equal(version.VerFindFileA.handler([0, 0x10, 0x30, 0x50, 0, 0, DEST, DESTLEN]),
        4 | 1, 'VFF_BUFFTOOSMALL and VFF_CURNEDEST');
    assert.equal(readAt(DEST), 'C:\\');
    assert.equal(memory[DESTLEN], 'C:\\Games\\Doom'.length + 1);

    // Wine's install test: no program directory recommends none, and a file
    // found nowhere then has its empty current directory as its destination.
    put(0x80, 'Nothing.dll');
    memory.set(new Uint8Array([0x04, 1, 0, 0]), CURLEN);
    memory.set(new Uint8Array([0x04, 1, 0, 0]), DESTLEN);
    assert.equal(version.VerFindFileA.handler([0, 0x80, 0, 0, CUR, CURLEN, DEST, DESTLEN]), 0);
    assert.equal(memory[DESTLEN], 1);

    // The current directory is searched as OpenFile searches it, and a program
    // the engine runs in the system folder is a copy there.
    files.nodes.set('C:\\Temp\\Save.tmp', Uint8Array.from([1]));
    put(0x90, 'Save.tmp');
    memory.set(new Uint8Array([0x04, 1, 0, 0]), CURLEN);
    memory.set(new Uint8Array([0x04, 1, 0, 0]), DESTLEN);
    const searching = /** @type {any} */ (createVersionFunctions({ ...host,
        currentDirectory: ()=>'C:\\Temp',
        systemProgram: (/** @type {string} */ path)=>path === 'C:\\WINDOWS\\regedit.exe' }));
    assert.equal(searching.VerFindFileA.handler([0, 0x90, 0, 0, CUR, CURLEN, DEST, DESTLEN]), 1);
    assert.equal(readAt(CUR), 'C:\\Temp');
    put(0xa0, 'regedit.exe');
    memory.set(new Uint8Array([0x04, 1, 0, 0]), CURLEN);
    assert.equal(searching.VerFindFileA.handler([0, 0xa0, 0, 0, CUR, CURLEN, DEST, DESTLEN]), 1);
    assert.equal(readAt(CUR), 'C:\\WINDOWS');
    assert.equal(argBytesOf(version.VerFindFileA), 32);
});

test('the ANSI answers are in the ANSI page: a string value, and a directory', ()=>{
    // A text value is UTF-16 and reaches an ANSI caller as
    // WideCharToMultiByte(CP_ACP) writes it, where the trade mark is 0x99,
    // the euro sign 0x80 and an em dash 0x97, and a character the page lacks
    // is the default character; a directory VerFindFileA was given goes back
    // in the bytes it was read from.
    const m = machine(node('VS_VERSION_INFO', {
        value: fixedInfo(),
        children: [node('StringFileInfo', {
            children: [node('040904b0', {
                children: [node('LegalTrademarks', { text: 'X\u2122 \u20ac\u2014\u0416' })],
            })],
        })],
    }));
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, 0x400, 0x400]);
    m.putString(0x20, '\\StringFileInfo\\040904b0\\LegalTrademarks');
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    const at = m.get32(0x30);
    assert.deepEqual([...m.memory.subarray(at, at + 7)], [0x58, 0x99, 0x20, 0x80, 0x97, 0x3f, 0]);

    m.memory.set([0x44, 0x2e, 0x64, 0x6c, 0x6c, 0], 0x40);
    m.memory.set([0x43, 0x3a, 0x5c, 0x80, 0x99, 0], 0x50);
    m.memory.set([0x04, 1, 0, 0], 0x1f00);
    assert.equal(m.version.VerFindFileA.handler([0, 0x40, 0x50, 0x50, 0, 0, 0x1e00, 0x1f00]),
        1, 'found nowhere: VFF_CURNEDEST');
    assert.deepEqual([...m.memory.subarray(0x1e00, 0x1e06)], [0x43, 0x3a, 0x5c, 0x80, 0x99, 0]);
});

test('VerInstallFileA expands a compressed source into the destination directory', ()=>{
    const memory = new Uint8Array(0x2000);
    /** @param {number} at @param {string} text */
    const put = (at, text)=>memory.set(
        new Uint8Array([...text].map(c=>c.charCodeAt(0)).concat([0])), at);
    const files = /** @type {any} */ (fakeFiles());
    // "abababab" packed the SZDD way: two literals then an eight-byte backref.
    files.nodes.set('C:\\TEMP\\set3.TMP', Uint8Array.from([
        0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33, 0x41, 0, 8, 0, 0, 0,
        0b00000011, 0x61, 0x62, 0xf0, 0xf3,
    ]));
    const host = {
        guest: guestOver(memory),
        setLastError: ()=>{},
        files,
    };
    const version = /** @type {any} */ (createVersionFunctions(host));
    put(0x10, 'set3.TMP');
    put(0x30, 'Setup.dll');
    put(0x50, 'C:\\TEMP');
    put(0x80, 'C:\\TEMP\\isp2.TMP');
    const TMP = 0x400;
    const TMPLEN = 0x500;
    memory.set(new Uint8Array([0x04, 1, 0, 0]), TMPLEN);

    const result = version.VerInstallFileA.handler([0, 0x10, 0x30, 0x50, 0x80, 0, TMP, TMPLEN]);
    assert.equal(result, 0, 'zero is success, and the branch that leaves no temp file');
    assert.equal(new TextDecoder().decode(files.nodes.get('C:\\TEMP\\isp2.TMP\\Setup.dll')),
        'abababab', 'the destination holds the expanded bytes');
    assert.equal(memory[TMP], 0, 'and no temp file was named');

    // A source that is not there is reported as unreadable, not as created.
    // The flag is the documented VIF_CANNOTREADSRC: a caller tests the bits
    // it knows, and 0x40 is VIF_WRITEPROT, a different complaint.
    put(0x10, 'missing.dl_');
    assert.equal(
        version.VerInstallFileA.handler([0, 0x10, 0x30, 0x50, 0x80, 0, TMP, TMPLEN]), 0x10000);
    // Wine's install test: no names or no directories are the same answer.
    assert.equal(version.VerInstallFileA.handler([0, 0, 0, 0, 0, 0, TMP, TMPLEN]), 0x10000);
    assert.equal(version.VerInstallFileA.handler([0, 0x10, 0, 0, 0, 0, TMP, TMPLEN]), 0x10000);
    assert.equal(memory[TMP], 0, 'and no temp file was named');

    // Past a mebibyte, held in pieces: expanded as it is read, written as it expands.
    const data = Uint8Array.from({ length: (1 << 20) + 5 }, (_, at)=>at * 13 & 0xff);
    const body = [];
    for (let at = 0; at < data.length; at += 8)
    {
        body.push(0xff, ...data.subarray(at, at + 8));
    }
    files.nodes.set('C:\\TEMP\\large.TMP', Uint8Array.from([
        0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33, 0x41, 0, data.length & 0xff,
        data.length >>> 8 & 0xff, data.length >>> 16 & 0xff, 0, ...body,
    ]));
    put(0x10, 'large.TMP');
    assert.equal(version.VerInstallFileA.handler([0, 0x10, 0x30, 0x50, 0x80, 0, TMP, TMPLEN]), 0);
    assert.deepEqual(files.nodes.get('C:\\TEMP\\isp2.TMP\\Setup.dll'), data);
});

test('VerInstallFileA keeps a newer file already in place and says so, unless forced', ()=>{
    const memory = new Uint8Array(0x2000);
    /** @param {number} at @param {string} text */
    const put = (at, text)=>memory.set(
        new Uint8Array([...text].map(c=>c.charCodeAt(0)).concat([0])), at);
    const files = /** @type {any} */ (fakeFiles());
    files.nodes.set('C:\\TEMP\\new.dll', Uint8Array.from([1, 2]));
    files.nodes.set('C:\\SYS\\old.dll', Uint8Array.from([9]));
    files.nodes.set('C:\\SYS\\newer.dll', Uint8Array.from([9]));
    /** @param {number} major */
    const versioned = major=>{
        const info = fixedInfo();
        new DataView(info.buffer).setUint32(8, major << 16, true);
        return node('VS_VERSION_INFO', { value: info });
    };
    /** @type {Record<string, Uint8Array>} */
    const versions = {
        'C:\\TEMP\\new.dll': versioned(10),
        'C:\\SYS\\old.dll': versioned(9),
        'C:\\SYS\\newer.dll': versioned(11),
    };
    const host = {
        guest: guestOver(memory),
        setLastError: ()=>{},
        versionInfo: (/** @type {string} */ path)=>versions[path] ?? null,
        files,
    };
    const version = /** @type {any} */ (createVersionFunctions(host));
    put(0x10, 'new.dll');
    put(0x30, 'old.dll');
    put(0x40, 'newer.dll');
    put(0x50, 'C:\\TEMP');
    put(0x80, 'C:\\SYS');
    const VIF_SRCOLD = 0x4;
    const VIFF_FORCEINSTALL = 0x1;

    assert.equal(version.VerInstallFileA.handler([0, 0x10, 0x30, 0x50, 0x80, 0, 0, 0]), 0,
        'an older one in place is replaced');
    assert.deepEqual([...files.nodes.get('C:\\SYS\\old.dll')], [1, 2]);
    assert.equal(version.VerInstallFileA.handler([0, 0x10, 0x40, 0x50, 0x80, 0, 0, 0]),
        VIF_SRCOLD, 'a newer one is kept');
    assert.deepEqual([...files.nodes.get('C:\\SYS\\newer.dll')], [9]);
    assert.equal(version.VerInstallFileA.handler(
        [VIFF_FORCEINSTALL, 0x10, 0x40, 0x50, 0x80, 0, 0, 0]), 0, 'unless forced');
    assert.deepEqual([...files.nodes.get('C:\\SYS\\newer.dll')], [1, 2]);
});

test('VerInstallFileA without a volume reports it cannot create the file', ()=>{
    const memory = new Uint8Array(0x100);
    const host = {
        guest: guestOver(memory),
        setLastError: ()=>{},
    };
    const version = /** @type {any} */ (createVersionFunctions(host));
    assert.equal(version.VerInstallFileA.handler([0, 0, 0, 0, 0, 0, 0, 0]), 0x800,
        'VIF_CANNOTCREATE by its documented value');
});

test('a DirectX library names the bottle\'s DirectX on a system that has none of its own', ()=>{
    const resource = systemVersionResource('ddraw.dll', WINDOWS_VERSIONS.win2000, '4.07.00.0700');
    const text = String.fromCharCode(...new Uint16Array(resource.buffer, resource.byteOffset,
        resource.length >> 1));
    assert.ok(text.includes('4.07.00.0700'), 'FileVersion and ProductVersion');
    assert.ok(!text.includes('4.09.00.0904'));
    const fixed = new DataView(resource.buffer, resource.byteOffset);
    // VS_FIXEDFILEINFO follows its signature, the file version two dwords on.
    const signature = [...Array(resource.length >> 2).keys()]
        .find(word=>fixed.getUint32(word * 4, true) === 0xfeef04bd) ?? -1;
    assert.equal(fixed.getUint32(signature * 4 + 8, true), 0x00040007,
        'the fixed block\'s file version, too');
});

test('XP\'s DirectX files carry the system\'s build, newer than a DirectX 9 redistributable\'s',
    ()=>{
        // A setup's DXSETUP compared ddraw.dll, at 4.9.0.904, with its
        // 5.3.1.904, found the system's older, could not back it up and asked
        // for a restart to replace it; on XP the file is the system's own.
        /** @param {string} name */
        const fileVersion = name=>{
            const resource = systemVersionResource(name, WINDOWS_VERSIONS.winxp);
            const fixed = new DataView(resource.buffer, resource.byteOffset);
            const signature = [...Array(resource.length >> 2).keys()]
                .find(word=>fixed.getUint32(word * 4, true) === 0xfeef04bd) ?? -1;
            const most = fixed.getUint32(signature * 4 + 8, true);
            const least = fixed.getUint32(signature * 4 + 12, true);
            return [most >>> 16, most & 0xffff, least >>> 16, least & 0xffff];
        };
        /** @param {number[]} a @param {number[]} b */
        const newer = (a, b)=>{
            const at = a.findIndex((part, index)=>part !== b[index]);
            return at >= 0 && a[at] > b[at];
        };
        for (const name of ['ddraw.dll', 'dsound.dll', 'd3d8.dll', 'd3d9.dll', 'dinput.dll',
            'dinput8.dll', 'dplayx.dll', 'dpnhpast.dll'])
        {
            assert.deepEqual(fileVersion(name), [5, 3, 2600, 5512], name);
            assert.ok(newer(fileVersion(name), [5, 3, 1, 904]), `${name} over the redistributable`);
        }
        assert.deepEqual(fileVersion('d3dx9_30.dll'), [4, 9, 0, 904],
            'a library XP does not ship still names the DirectX');
    });

test('the browser\'s and the player\'s files carry their versions, as the registry says them',
    ()=>{
        // A setup's IExpress package checks shdocvw.dll for Internet Explorer
        // 4.71 or later and msdxm.ocx for Media Player 5.1; neither was a
        // file the engine answers for, so both read as missing and the setup
        // refused with "This install requires IE 4.0 or greater".
        const xp = WINDOWS_VERSIONS.winxp;
        /** @param {string} name */
        const fileVersion = name=>{
            const resource = systemVersionResource(name, xp);
            const fixed = new DataView(resource.buffer, resource.byteOffset);
            const signature = [...Array(resource.length >> 2).keys()]
                .find(word=>fixed.getUint32(word * 4, true) === 0xfeef04bd) ?? -1;
            const most = fixed.getUint32(signature * 4 + 8, true);
            const least = fixed.getUint32(signature * 4 + 12, true);
            return [most >>> 16, most & 0xffff, least >>> 16, least & 0xffff].join('.');
        };
        assert.equal(fileVersion('SHDOCVW.DLL'), xp.components?.internetExplorer);
        assert.equal(fileVersion('wmp.dll'), xp.components?.mediaPlayer);
        assert.equal(fileVersion('msdxm.ocx'), '6.4.9.1133', 'above the 5.1.701.52 a setup asks');
        assert.equal(fileVersion('kernel32.dll'), '5.1.2600.0', 'the system\'s own, as before');

        const hive = createHive({ windows: xp });
        const local = /** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE));
        /** @param {string} path @param {string} name */
        const text = (path, name)=>{
            const key = hive.open(local, path);
            assert.ok(key, path);
            return String.fromCharCode(...(hive.getValue(key, name)?.data ?? []))
                .replace(/\0+$/, '');
        };
        assert.equal(text('SOFTWARE\\Microsoft\\Internet Explorer', 'Version'),
            fileVersion('shdocvw.dll'), 'the registry and the file agree');
        assert.equal(text('SOFTWARE\\Microsoft\\MediaPlayer\\PlayerUpgrade', 'PlayerVersion'),
            fileVersion('wmp.dll').replaceAll('.', ','));
    });

test('VerLanguageName names the language a translation is in, as kernel32\'s call does', ()=>{
    const { memory, version, readString } = machine();
    assert.equal(argBytesOf(version.VerLanguageNameA), 12);
    assert.equal(argBytesOf(version.VerLanguageNameW), 12);
    assert.equal(version.VerLanguageNameA.handler([0x0409, 0x100, 64]), 23);
    assert.equal(readString(0x100), 'English (United States)');
    assert.equal(version.VerLanguageNameA.handler([0x0411, 0x100, 4]), 8, 'Japanese, cut');
    assert.equal(readString(0x100), 'Jap');
    assert.equal(memory[0x104], 'i'.charCodeAt(0));
    memory.fill(0xcc, 0x200, 0x210);
    assert.equal(version.VerLanguageNameW.handler([0x0411, 0x200, 1]), 8);
    assert.deepEqual([...memory.subarray(0x200, 0x204)], [0, 0, 0xcc, 0xcc]);
    assert.equal(version.VerLanguageNameW.handler([0x0411, 0x200, 3]), 8);
    assert.deepEqual([...memory.subarray(0x200, 0x208)], [74, 0, 97, 0, 0, 0, 0xcc, 0xcc]);
    assert.equal(version.VerLanguageNameW.handler([0x0000, 0x200, 64]), 16);
    assert.equal(String.fromCharCode(...new Uint16Array(memory.slice(0x200, 0x222).buffer)),
        'Language Neutral\0');
    assert.equal(version.VerLanguageNameA.handler([0x7777, 0x100, 64]), 16,
        'a language not in the table is named as the neutral one');
});

test('a wide path is read whole, not cut at half of MAX_PATH', ()=>{
    // The reader's limit is in bytes; read in characters, a path of 200
    // characters reached the volume cut to 130 and named another file.
    const memory = new Uint8Array(0x2000);
    const path = `C:\\${'d'.repeat(190)}\\x.dll`;
    [...`${path}\0`].forEach((c, i)=>{
        memory[0x100 + i * 2] = c.charCodeAt(0);
    });
    /** @type {string[]} */
    const asked = [];
    const host = {
        guest: guestOver(memory),
        setLastError: ()=>{},
        files: /** @type {any} */ ({ stat: (/** @type {string} */ p)=>{
            asked.push(p);
            return null;
        } }),
    };
    const version = /** @type {any} */ (createVersionFunctions(host));
    assert.equal(version.GetFileVersionInfoSizeW.handler([0x100, 0]), 0);
    assert.deepEqual(asked, [path]);
});

test('a text node with a byte count still answers both spellings of VerQueryValue', ()=>{
    const child = node('Label', { text: 'ABC' });
    child[2] = 8; // Some writers count the four UTF-16 units in bytes.
    const tree = node('VS_VERSION_INFO', { value: fixedInfo(), children: [child] });
    const m = machine(tree);
    m.host.guest.contiguous = ()=>null;
    m.memory.set(tree, 0x400);
    m.putWide(0x100, '\\Label');
    m.putString(0x200, '\\Label');
    assert.equal(m.version.VerQueryValueW.handler([0x400, 0x100, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 8);
    assert.equal(m.host.guest.wstr(m.get32(0x30), 8), 'ABC');
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x200, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 8);
    assert.equal(m.readString(m.get32(0x30)), 'ABC');
});

test('a short version node cannot take a partial unit or text from its sibling', ()=>{
    const child = node('Label', { text: 'ABC' });
    child[2] = 8;
    child[0] -= 3; // Only two complete units and the low byte of C remain.
    const tree = node('VS_VERSION_INFO', { value: fixedInfo(), children: [
        child, node('Second', { text: 'DEF' }),
    ] });
    const m = machine(tree);
    m.memory.set(tree, 0x400);
    m.putString(0x200, '\\Label');
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x200, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 8);
    assert.equal(m.readString(m.get32(0x30)), 'AB');
});

test('a name with no value is found: a length of zero, pointing where its value would be', ()=>{
    const m = machine(node('VS_VERSION_INFO', {
        value: fixedInfo(),
        children: [node('StringFileInfo', {
            children: [node('FFFF0000', { children: [node('FileVersion')] })],
        })],
    }));
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, 0x400, 0x400]);
    m.putString(0x100, '\\StringFileInfo\\FFFF0000\\FileVersion');
    m.memory.set([0xef, 0xbe, 0xad, 0xde, 0xef, 0xbe, 0xad, 0xde], 0x30);
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x100, 0x30, 0x34]), 1);
    assert.equal(m.get32(0x34), 0, 'no value');
    assert.ok(m.get32(0x30) > 0x400 && m.get32(0x30) < 0x800, 'a pointer into the block');
    m.putString(0x100, '\\StringFileInfo\\FFFF0000\\ProductVersion');
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x100, 0x30, 0x34]), 0, 'not there');
});

test('a system program the engine runs carries the system\'s version, as an application', ()=>{
    const m = machine(/** @type {any} */ (null));
    const host = /** @type {any} */ ({ ...m.host, files: { stat: ()=>null },
        systemProgram: (/** @type {string} */ path)=>
            path.toLowerCase() === 'c:\\windows\\system32\\regsvr32.exe' });
    const version = /** @type {any} */ (createVersionFunctions(host));
    m.putString(0x10, 'C:\\WINDOWS\\system32\\regsvr32.exe');
    assert.ok(version.GetFileVersionInfoSizeA.handler([0x10, 0]) > 0);
    version.GetFileVersionInfoA.handler([0x10, 0, 0x800, 0x400]);
    m.putString(0x20, '\\');
    assert.equal(version.VerQueryValueA.handler([0x400, 0x20, 0x30, 0x34]), 1);
    assert.equal(m.get32(m.get32(0x30) + 36), 1, 'VFT_APP');
    m.putString(0x10, 'C:\\WINDOWS\\system32\\calc.exe');
    assert.equal(version.GetFileVersionInfoSizeA.handler([0x10, 0]), 0, 'one it does not run');
});

test('in a 64-bit process VerQueryValue answers its value\'s pointer at eight bytes', ()=>{
    const m = machine(block(), 8);
    m.putString(0x10, 'C:\\thing.exe');
    m.version.GetFileVersionInfoA.handler([0x10, 0, ROOMY, 0x400]);
    m.putString(0x20, '\\StringFileInfo\\040904b0\\ProductName');
    m.memory.fill(0xff, 0x80, 0x88);
    assert.equal(m.version.VerQueryValueA.handler([0x400, 0x20, 0x80, 0x90]), 1);
    assert.equal(m.get32(0x84), 0, 'the pointer\'s upper dword');
    assert.equal(m.readString(m.get32(0x80)), 'A Program');
});

test('VerInstallFile of a source that ends before its size cannot read it and leaves no file', ()=>{
    const memory = new Uint8Array(0x2000);
    /** @param {number} at @param {string} text */
    const put = (at, text)=>memory.set([...text, '\0'].map(c=>c.charCodeAt(0)), at);
    const files = /** @type {any} */ (fakeFiles());
    files.nodes.set('C:\\TEMP\\a.dll', Uint8Array.of(1, 2, 3, 4));
    const { stat } = files;
    files.stat = (/** @type {string} */ path)=>{
        const entry = stat(path);
        return entry && path.endsWith('a.dll') ? { ...entry, size: entry.size + 5 } : entry;
    };
    /** @type {string[]} */
    const removed = [];
    files.remove = (/** @type {string} */ path)=>{
        removed.push(path);
        return files.nodes.delete(path);
    };
    const version = /** @type {any} */ (createVersionFunctions({ guest: guestOver(memory),
        setLastError: ()=>{}, files }));
    put(0x10, 'a.dll');
    put(0x30, 'b.dll');
    put(0x50, 'C:\\TEMP');
    put(0x80, 'C:\\OUT');
    assert.equal(version.VerInstallFileA.handler([0, 0x10, 0x30, 0x50, 0x80, 0, 0, 0]), 0x10000,
        'VIF_CANNOTREADSRC');
    assert.deepEqual(removed, ['C:\\OUT\\b.dll']);
    assert.equal(files.nodes.has('C:\\OUT\\b.dll'), false);
});
