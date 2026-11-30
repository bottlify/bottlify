/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPathFunctions, splitPath, fullPath } from './paths.js';
import { fakeMemory, fakeVolume as fakeFiles } from './harness.test.js';
import { decodeAnsi } from '../kernel32/locale.js';
import { guestWindow } from './guest-window.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

/** A volume with the handful of operations the path functions reach for. */
function fakeVolume(existing = ['C:\\game', 'C:\\game\\data.mpq']){
    const entries = new Set(existing);
    let current = 'C:\\game';
    return {
        entries,
        stat: (/** @type {string} */ path)=>({ exists: entries.has(path) }),
        remove(/** @type {string} */ path){
            return entries.delete(path);
        },
        rename(/** @type {string} */ from, /** @type {string} */ to){
            if (!entries.delete(from))
            {
                return false;
            }
            entries.add(to);
            return true;
        },
        mkdir(/** @type {string} */ path){
            if (entries.has(path))
            {
                return false;
            }
            entries.add(path);
            return true;
        },
        currentDirectory: ()=>current,
        setCurrentDirectory(/** @type {string} */ path){
            current = path;
        },
    };
}

const build = ()=>{
    const memory = fakeMemory();
    const files = fakeVolume();
    return {
        memory,
        files,
        table: /** @type {Record<string, any>} */ (createPathFunctions({ ...memory, files })),
    };
};

test('a path splits at the colon, the last separator and the last dot', ()=>{
    assert.deepEqual(splitPath('C:\\game\\war.exe'),
        { drive: 'C:', directory: '\\game\\', name: 'war', extension: '.exe' });
    assert.deepEqual(splitPath('data/sound.wav'),
        { drive: '', directory: 'data/', name: 'sound', extension: '.wav' });
    assert.deepEqual(splitPath('readme'),
        { drive: '', directory: '', name: 'readme', extension: '' });
});

test('a leading dot is a name, not an empty extension', ()=>{
    assert.deepEqual(splitPath('.config'),
        { drive: '', directory: '', name: '.config', extension: '' });
});

test('only the last dot separates the extension', ()=>{
    const parts = splitPath('archive.tar.gz');
    assert.equal(parts.name, 'archive.tar');
    assert.equal(parts.extension, '.gz');
});

test('_splitpath writes only the pieces the caller asked for', ()=>{
    const { memory, table } = build();
    const name = memory.allocate(64);
    const extension = memory.allocate(64);
    table._splitpath.handler([memory.put('C:\\game\\war.exe'), 0, 0, name, extension]);
    assert.equal(memory.text(name), 'war');
    assert.equal(memory.text(extension), '.exe');
});

test('_makepath supplies the separators the caller left out', ()=>{
    const { memory, table } = build();
    const path = memory.allocate(128);
    table._makepath.handler([path, memory.put('C'), memory.put('\\game'),
        memory.put('war'), memory.put('exe')]);
    assert.equal(memory.text(path), 'C:\\game\\war.exe');
});

test('_makepath leaves separators that are already there', ()=>{
    const { memory, table } = build();
    const path = memory.allocate(128);
    table._makepath.handler([path, memory.put('C:'), memory.put('\\game\\'),
        memory.put('war'), memory.put('.exe')]);
    assert.equal(memory.text(path), 'C:\\game\\war.exe');
});

test('a relative path resolves against the working directory', ()=>{
    assert.equal(fullPath('data\\x.mpq', 'C:\\game'), 'C:\\game\\data\\x.mpq');
    assert.equal(fullPath('\\rooted', 'C:\\game'), 'C:\\rooted');
    assert.equal(fullPath('D:\\other', 'C:\\game'), 'D:\\other');
});

test('dot and double dot are flattened, and the root is the floor', ()=>{
    assert.equal(fullPath('.\\a\\..\\b', 'C:\\game'), 'C:\\game\\b');
    assert.equal(fullPath('..\\..\\..\\..\\x', 'C:\\game'), 'C:\\x');
});

test('_fullpath allocates when handed a null buffer, and refuses a short one', ()=>{
    const { memory, table } = build();
    const allocated = table._fullpath.handler([0, memory.put('data'), 0]);
    assert.equal(memory.text(allocated), 'C:\\game\\data');
    assert.equal(table._fullpath.handler([memory.allocate(64), memory.put('data'), 4]), 0);
});

test('_getcwd fills the buffer and answers it', ()=>{
    const { memory, table } = build();
    const buffer = memory.allocate(64);
    assert.equal(table._getcwd.handler([buffer, 64]), buffer);
    assert.equal(memory.text(buffer), 'C:\\game');
});

test('_getcwd with no buffer allocates at least the size it was given', ()=>{
    // "A buffer of at least size maxlen (more only if necessary)": a caller
    // that passes 260 appends a file name to the directory in place, into the
    // room it asked for.
    const memory = fakeMemory();
    /** @type {number[]} */
    const sizes = [];
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: fakeVolume(),
        allocate: (/** @type {number} */ bytes)=>{
            sizes.push(bytes);
            return memory.allocate(bytes);
        },
    }));

    const roomy = table._getcwd.handler([0, 260]);
    assert.equal(memory.text(roomy), 'C:\\game');
    assert.equal(sizes.at(-1), 260);

    table._getcwd.handler([0, 0]);
    assert.equal(sizes.at(-1), 'C:\\game'.length + 1, 'and never less than the path needs');
});

test('the operations answer zero for success and -1 for failure', ()=>{
    const { memory, files, table } = build();
    assert.equal(table._chdir.handler([memory.put('C:\\game')]), 0);
    assert.equal(table._chdir.handler([memory.put('C:\\nowhere')]), -1);
    assert.equal(table._mkdir.handler([memory.put('C:\\new')]), 0);
    assert.equal(table._mkdir.handler([memory.put('C:\\new')]), -1, 'it exists already');
    assert.ok(files.entries.has('C:\\new'));
});

test('remove and rename act on the volume, and _access asks whether it exists', ()=>{
    const { memory, files, table } = build();
    assert.equal(table._access.handler([memory.put('C:\\game\\data.mpq'), 0]), 0);
    assert.equal(table._waccess.handler([memory.putWide('C:\\game\\data.mpq'), 0]), 0);
    assert.equal(table._waccess.handler([memory.putWide('C:\\game\\none.mpq'), 0]), -1);
    assert.equal(table._waccess.handler([0, 0]), -1, 'no path');
    assert.equal(table.rename.handler(
        [memory.put('C:\\game\\data.mpq'), memory.put('C:\\game\\old.mpq')]), 0);
    assert.equal(table._access.handler([memory.put('C:\\game\\data.mpq'), 0]), -1);
    assert.equal(table.remove.handler([memory.put('C:\\game\\old.mpq')]), 0);
    assert.equal(files.entries.has('C:\\game\\old.mpq'), false);
});

test('the wide names make, rename and remove the same entries', ()=>{
    const { memory, files, table } = build();
    assert.equal(table._wmkdir.handler([memory.putWide('C:\\game\\mods')]), 0);
    assert.equal(table._wmkdir.handler([memory.putWide('C:\\game\\mods')]), -1, 'taken now');
    assert.equal(table._wrename.handler(
        [memory.putWide('C:\\game\\data.mpq'), memory.putWide('C:\\game\\mods\\data.mpq')]), 0);
    assert.equal(files.entries.has('C:\\game\\mods\\data.mpq'), true);
    assert.equal(table._wunlink.handler([memory.putWide('C:\\game\\mods\\data.mpq')]), 0);
    assert.equal(table._wremove.handler([memory.putWide('C:\\game\\mods\\data.mpq')]), -1,
        'gone already');
    assert.equal(table._wrmdir.handler([memory.putWide('C:\\game\\mods')]), 0);
    assert.equal(files.entries.has('C:\\game\\mods'), false);
    assert.equal(table._wunlink.handler([0]), -1, 'no path');
});

test('a removal leaves the last error DeleteFile and RemoveDirectory leave', ()=>{
    // Wine's msvcp140 test_Unlink: msvcp140's _Unlink reads its code from
    // the last error after the universal runtime's _wremove.
    const memory = fakeMemory();
    const files = fakeVolume(['C:\\game', 'C:\\game\\data.mpq', 'C:\\game\\saves',
        'C:\\game\\saves\\one.sav']);
    /** @type {number[]} */
    const last = [];
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory, files, errno: ()=>{}, setLastError: code=>last.push(code),
    }));
    table._wremove.handler([memory.putWide('C:\\game\\none.txt')]);
    table._wremove.handler([memory.putWide('C:\\game\\gone\\none.txt')]);
    files.remove = ()=>false;
    table._wremove.handler([memory.putWide('C:\\game\\saves')]);
    table._rmdir.handler([memory.put('C:\\game\\saves')]);
    assert.deepEqual(last, [2, 3, 5, 145],
        'not found, no folder on the way, a folder to DeleteFile, a folder not empty');
});

test('a failing operation says why in errno, as each one documents', ()=>{
    const memory = fakeMemory();
    const files = fakeVolume(['C:\\game', 'C:\\game\\data.mpq', 'C:\\game\\saves']);
    /** @type {number[]} */
    const errno = [];
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory, files, errno: code=>errno.push(code),
    }));
    const ENOENT = 2;
    const EACCES = 13;
    const EEXIST = 17;
    const ERANGE = 34;
    const ENOTEMPTY = 41;
    /** @param {string} name @param {number[]} args */
    const fails = (name, ...args)=>{
        const answer = table[name].handler(args);
        return [answer, errno.pop()];
    };

    assert.deepEqual(fails('_getcwd', memory.allocate(4), 4), [0, ERANGE], 'the path is longer');
    assert.deepEqual(fails('_chdir', memory.put('C:\\nowhere')), [-1, ENOENT]);
    assert.deepEqual(fails('_mkdir', memory.put('C:\\game\\saves')), [-1, EEXIST]);
    files.mkdir = ()=>false;
    assert.deepEqual(fails('_mkdir', memory.put('C:\\gone\\saves')), [-1, ENOENT],
        'the directory above is missing');
    assert.deepEqual(fails('_unlink', memory.put('C:\\game\\none.txt')), [-1, ENOENT]);
    assert.deepEqual(fails('remove', memory.put('C:\\game\\none.txt')), [-1, ENOENT]);
    assert.deepEqual(fails('_rmdir', memory.put('C:\\game\\none')), [-1, ENOENT]);
    assert.deepEqual(fails('rename', memory.put('C:\\game\\none.txt'), memory.put('C:\\x')),
        [-1, ENOENT], 'the old name is not there');
    assert.deepEqual(fails('_access', memory.put('C:\\game\\none.txt'), 0), [-1, ENOENT]);

    // What is there and still refused: the volume declines, and the name
    // exists, so it is not a missing path.
    files.remove = ()=>false;
    files.rename = ()=>false;
    assert.deepEqual(fails('_unlink', memory.put('C:\\game\\data.mpq')), [-1, EACCES]);
    assert.deepEqual(fails('remove', memory.put('C:\\game\\data.mpq')), [-1, EACCES]);
    assert.deepEqual(fails('_rmdir', memory.put('C:\\game\\saves')), [-1, ENOTEMPTY]);
    assert.deepEqual(fails('rename', memory.put('C:\\game\\data.mpq'), memory.put('C:\\game')),
        [-1, EACCES]);
    assert.deepEqual(errno, [], 'nothing else was set');

    assert.equal(table._chdir.handler([memory.put('C:\\game')]), 0);
    assert.deepEqual(errno, [], 'and success leaves errno alone');
});

test('_getdrives reports C and nothing else', ()=>{
    assert.equal(build().table._getdrives.handler([]), 0b100);
});

/** `struct _finddata_t` as msvcrt.dll lays it out: 32-bit times, 260 bytes of name. */
const FIND = { ATTRIB: 0, CREATE: 4, ACCESS: 8, WRITE: 12, SIZE: 16, NAME: 20, BYTES: 280 };

function finder(){
    const memory = fakeMemory();
    const written = Date.UTC(2003, 6, 1);
    const files = fakeFiles({
        'C:\\game\\a.dat': new Uint8Array(3),
        'C:\\game\\b.dat': new Uint8Array(5),
        'C:\\game\\readme.txt': new Uint8Array(1),
    }, { directories: ['C:\\', 'C:\\game', 'C:\\game\\maps'], modified: written });
    /** @type {number[]} */
    const errno = [];
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory, files, errno: code=>errno.push(code),
    }));
    const data = memory.allocate(FIND.BYTES);
    const found = ()=>{
        const view = new DataView(memory.bytes.buffer, data, FIND.BYTES);
        return {
            name: memory.text(data + FIND.NAME),
            attrib: view.getUint32(FIND.ATTRIB, true),
            size: view.getUint32(FIND.SIZE, true),
            times: [FIND.CREATE, FIND.ACCESS, FIND.WRITE].map(at=>view.getUint32(at, true)),
        };
    };
    return { memory, table, errno, data, found, written };
}

test('_findfirst and _findnext walk what matches, and -1 with ENOENT ends the walk', ()=>{
    const { memory, table, errno, data, found, written } = finder();
    const handle = table._findfirst.handler([memory.put('C:\\game\\*.dat'), data]);
    assert.notEqual(handle, -1);
    assert.deepEqual(found(), {
        name: 'a.dat', attrib: 0x20, size: 3, times: Array(3).fill(written / 1000),
    }, 'an archive-flagged file, as FindFirstFile reports it');
    assert.equal(table._findnext.handler([handle, data]), 0);
    assert.equal(found().name, 'b.dat');
    assert.equal(table._findnext.handler([handle, data]), -1);
    assert.deepEqual(errno.splice(0), [2]);
    assert.equal(table._findclose.handler([handle]), 0);
    assert.equal(table._findclose.handler([handle]), -1, 'closed already');
    assert.equal(table._findnext.handler([handle, data]), -1);
    assert.deepEqual(errno.splice(0), [9, 2]);
});

test('_findfirst finds a directory by its name and says it is one', ()=>{
    const { memory, table, data, found } = finder();
    const handle = table._findfirst.handler([memory.put('C:\\game\\maps'), data]);
    assert.notEqual(handle, -1);
    assert.deepEqual([found().name, found().attrib], ['maps', 0x10]);
    assert.equal(table._findfirst.handler([memory.put('C:\\*.*'), data]) === -1, false,
        'the root, its separator kept');
    assert.equal(found().name, 'game');
});

test('_findfirst with nothing to match is -1 and ENOENT, and a null name EINVAL', ()=>{
    const { memory, table, errno, data } = finder();
    assert.equal(table._findfirst.handler([memory.put('C:\\game\\*.exe'), data]), -1);
    assert.equal(table._findfirst.handler([memory.put('C:\\none\\*.dat'), data]), -1);
    assert.equal(table._findfirst.handler([memory.put('C:\\game\\'), data]), -1);
    assert.equal(table._findfirst.handler([0, data]), -1);
    assert.deepEqual(errno, [2, 2, 2, 22]);
    assert.deepEqual([argBytesOf(table._findfirst), argBytesOf(table._findnext),
        argBytesOf(table._findclose)], [8, 8, 4]);
});

/** `struct _finddatai64_t` as msvcrt.dll lays it out: 32-bit times, the size 8-aligned. */
const FIND64 = { ATTRIB: 0, CREATE: 4, ACCESS: 8, WRITE: 12, SIZE: 16, NAME: 24, BYTES: 288 };

test('_findfirsti64 and _findnexti64 walk the same way into the 64-bit record', ()=>{
    const { memory, table, errno, written } = finder();
    const data = memory.allocate(FIND64.BYTES);
    memory.writeMemory(data, new Uint8Array(FIND64.BYTES).fill(0xcc));
    const view = new DataView(memory.bytes.buffer, data, FIND64.BYTES);

    const handle = table._findfirsti64.handler([memory.put('C:\\game\\*.dat'), data]);
    assert.notEqual(handle, -1);
    assert.equal(memory.text(data + FIND64.NAME), 'a.dat');
    assert.equal(view.getUint32(FIND64.ATTRIB, true), 0x20);
    assert.deepEqual([FIND64.CREATE, FIND64.ACCESS, FIND64.WRITE].map(at=>view.getUint32(at, true)),
        Array(3).fill(written / 1000));
    assert.equal(view.getBigUint64(FIND64.SIZE, true), 3n);
    assert.equal(view.getUint8(FIND64.BYTES - 1), 0, 'the whole record is written');

    assert.equal(table._findnexti64.handler([handle, data]), 0);
    assert.equal(memory.text(data + FIND64.NAME), 'b.dat');
    assert.equal(view.getBigUint64(FIND64.SIZE, true), 5n);
    assert.equal(table._findnexti64.handler([handle, data]), -1);
    assert.equal(table._findclose.handler([handle]), 0, 'one _findclose for both');
    assert.equal(table._findfirsti64.handler([memory.put('C:\\game\\*.exe'), data]), -1);
    assert.deepEqual(errno, [2, 2]);
    assert.deepEqual([argBytesOf(table._findfirsti64), argBytesOf(table._findnexti64)], [8, 8]);
});

/** `struct _wfinddatai64_t`: the same, with 260 wide characters of name. */
const WFIND64 = { ATTRIB: 0, CREATE: 4, SIZE: 16, NAME: 24, BYTES: 544 };

test('_wfindfirsti64 and _wfindnexti64 take a wide pattern and write wide names', ()=>{
    const { memory, table, errno, written } = finder();
    const data = memory.allocate(WFIND64.BYTES);
    memory.writeMemory(data, new Uint8Array(WFIND64.BYTES).fill(0xcc));
    const view = new DataView(memory.bytes.buffer, data, WFIND64.BYTES);

    const handle = table._wfindfirsti64.handler([memory.putWide('C:\\game\\*.dat'), data]);
    assert.notEqual(handle, -1);
    assert.equal(memory.wide(data + WFIND64.NAME), 'a.dat');
    assert.equal(view.getUint32(WFIND64.ATTRIB, true), 0x20);
    assert.equal(view.getUint32(WFIND64.CREATE, true), written / 1000);
    assert.equal(view.getBigUint64(WFIND64.SIZE, true), 3n);
    assert.equal(view.getUint8(WFIND64.BYTES - 1), 0, 'the whole record is written');

    assert.equal(table._wfindnexti64.handler([handle, data]), 0);
    assert.equal(memory.wide(data + WFIND64.NAME), 'b.dat');
    assert.equal(view.getBigUint64(WFIND64.SIZE, true), 5n);
    assert.equal(table._wfindnexti64.handler([handle, data]), -1);
    assert.equal(table._findclose.handler([handle]), 0);
    assert.equal(table._wfindfirsti64.handler([memory.putWide('C:\\game\\*.exe'), data]), -1);
    assert.equal(table._wfindfirsti64.handler([0, data]), -1);
    assert.deepEqual(errno, [2, 2, 22]);
    assert.deepEqual([argBytesOf(table._wfindfirsti64), argBytesOf(table._wfindnexti64)], [8, 8]);
});

/** `struct _wfinddata_t`: `_finddata_t` with 260 wide characters of name. */
const WFIND = { ATTRIB: 0, CREATE: 4, SIZE: 16, NAME: 20, BYTES: 540 };

test('_wfindfirst and _wfindnext take a wide pattern and write the 32-bit record', ()=>{
    // "The fields of this data type are the same as the fields of the
    // _finddata_t data type, except that in _wfinddata_t the name field is of
    // type wchar_t instead of type char."
    const { memory, table, errno, written } = finder();
    const data = memory.allocate(WFIND.BYTES);
    memory.writeMemory(data, new Uint8Array(WFIND.BYTES).fill(0xcc));
    const view = new DataView(memory.bytes.buffer, data, WFIND.BYTES);

    const handle = table._wfindfirst.handler([memory.putWide('C:\\game\\*.dat'), data]);
    assert.notEqual(handle, -1);
    assert.equal(memory.wide(data + WFIND.NAME), 'a.dat');
    assert.equal(view.getUint32(WFIND.ATTRIB, true), 0x20);
    assert.equal(view.getUint32(WFIND.CREATE, true), written / 1000);
    assert.equal(view.getUint32(WFIND.SIZE, true), 3);
    assert.equal(view.getUint8(WFIND.BYTES - 1), 0, 'the whole record is written');

    assert.equal(table._wfindnext.handler([handle, data]), 0);
    assert.equal(memory.wide(data + WFIND.NAME), 'b.dat');
    assert.equal(view.getUint32(WFIND.SIZE, true), 5);
    assert.equal(table._wfindnext.handler([handle, data]), -1);
    assert.equal(table._findclose.handler([handle]), 0);
    assert.equal(table._wfindfirst.handler([memory.putWide('C:\\game\\*.exe'), data]), -1);
    assert.equal(table._wfindfirst.handler([0, data]), -1);
    assert.deepEqual(errno, [2, 2, 22]);
    assert.deepEqual([argBytesOf(table._wfindfirst), argBytesOf(table._wfindnext)], [8, 8]);
});

test('_findfirsti64 reports a size past 4 GiB whole', ()=>{
    const memory = fakeMemory();
    const big = 5 * 2 ** 30;
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: {
            stat: ()=>({ exists: true, isDirectory: true, size: 0 }),
            list: ()=>[{ name: 'movie.bik', isDirectory: false, size: big }],
        },
    }));
    const data = memory.allocate(FIND64.BYTES);
    assert.notEqual(table._findfirsti64.handler([memory.put('C:\\game\\*.bik'), data]), -1);
    const view = new DataView(memory.bytes.buffer, data, FIND64.BYTES);
    assert.equal(view.getBigUint64(FIND64.SIZE, true), BigInt(big));
});

test('a path\'s pieces and a found name are written in the ANSI page', ()=>{
    // The memory layer reads an ANSI string as Windows-1252, where 0x80 is the
    // euro sign, 0x99 the trade mark and 0x97 an em dash; what goes back is in
    // the same page, so the pieces of a path are its own bytes, and a file
    // found on the volume is named in the bytes a program would open it by.
    const memory = fakeMemory();
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: {
            stat: ()=>({ exists: true, isDirectory: true, size: 0 }),
            list: ()=>[{ name: '\u20ac\u2122\u2014\u00e9.dat', isDirectory: false, size: 1 }],
        },
    }));
    const path = memory.allocate(16);
    memory.writeMemory(path,
        Uint8Array.of(0x43, 0x3a, 0x5c, 0x80, 0x5c, 0x99, 0x97, 0x2e, 0x97, 0));
    const directory = memory.allocate(16);
    const name = memory.allocate(16);
    const extension = memory.allocate(16);
    table._splitpath.handler([path, 0, directory, name, extension]);
    assert.deepEqual([...memory.bytes.subarray(directory, directory + 4)], [0x5c, 0x80, 0x5c, 0]);
    assert.deepEqual([...memory.bytes.subarray(name, name + 3)], [0x99, 0x97, 0]);
    assert.deepEqual([...memory.bytes.subarray(extension, extension + 3)], [0x2e, 0x97, 0]);

    const data = memory.allocate(FIND.BYTES);
    assert.notEqual(table._findfirst.handler([memory.put('C:\\game\\*.dat'), data]), -1);
    assert.deepEqual([...memory.bytes.subarray(data + FIND.NAME, data + FIND.NAME + 5)],
        [0x80, 0x99, 0x97, 0xe9, 0x2e]);
});

test('_tempnam names a file that is not there, in TMP\'s directory, the one asked, or here', ()=>{
    const memory = fakeMemory();
    const entries = new Set(['C:\\tmp', 'C:\\work', 'C:\\work\\wne1']);
    let tmp = /** @type {string | null} */ ('C:\\tmp');
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: {
            stat: (/** @type {string} */ path)=>({ exists: entries.has(path),
                isDirectory: entries.has(path) && !/wne/.test(path) }),
            currentDirectory: ()=>'C:\\here',
        },
        getenv: name=>(name === 'TMP' ? tmp : null),
    }));
    const first = memory.text(table._tempnam.handler([memory.put('C:\\work'), memory.put('wne')]));
    assert.match(first, /^C:\\tmp\\wne[0-9a-v]+$/, 'TMP first, when it is a directory');
    const second = memory.text(table._tempnam.handler([memory.put('C:\\work'), memory.put('wne')]));
    assert.notEqual(second, first, 'each name another');
    tmp = 'C:\\nowhere';
    const asked = memory.text(table._tempnam.handler([memory.put('C:\\work'), memory.put('wne')]));
    assert.match(asked, /^C:\\work\\wne/);
    assert.notEqual(asked, 'C:\\work\\wne1', 'a name a file has is passed over');
    assert.match(memory.text(table._tempnam.handler([0, 0])), /^C:\\here\\[0-9a-v]+$/);
});

test('tmpnam names a file in the root, a dot ending only the first name', ()=>{
    const memory = fakeMemory();
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: { stat: ()=>({ exists: false }), currentDirectory: ()=>'C:\\here' },
    }));
    const own = table.tmpnam.handler([0]);
    assert.match(memory.text(own), /^\\s[0-9a-v]+\.$/, 'a backslash, then a name ending in a dot');
    const buffer = memory.put('abc');
    assert.equal(table.tmpnam.handler([buffer]), buffer, 'the buffer of the caller is used');
    assert.match(memory.text(buffer), /^\\s[0-9a-v]+\.[0-9a-v]+$/);
    assert.equal(table.tmpnam.handler([0]), own, 'the runtime keeps one buffer');
});

test('a path operation refuses no path with -1 and EINVAL, reading nothing', ()=>{
    const memory = fakeMemory();
    /** @type {number[]} */
    const errno = [];
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        guest: { ...memory.guest, cstr: ()=>assert.fail('address zero read') },
        files: fakeVolume(),
        errno: code=>void errno.push(code),
    }));
    for (const name of ['_unlink', 'remove', '_rmdir', '_mkdir', '_chdir', '_access'])
    {
        assert.equal(table[name].handler([0, 0]), -1, name);
    }
    assert.equal(table.rename.handler([0x100, 0]), -1);
    assert.deepEqual(errno, new Array(7).fill(22));
});

test('_makepath takes the drive\'s first character, and _wmakepath joins the same', ()=>{
    const { memory, table } = build();
    const out = memory.allocate(64);
    table._makepath.handler([out, memory.put('c:\\'), memory.put('dir'), memory.put('file'),
        memory.put('ext')]);
    assert.equal(memory.text(out), 'c:dir\\file.ext');
    memory.writeMemory(out, memory.bytes.slice(memory.put('foo'), memory.put('foo') + 4));
    table._makepath.handler([out, out, 0, 0, 0]);
    assert.equal(memory.text(out), 'f:', 'the drive read from the buffer written');
    table._wmakepath.handler([out, 0, memory.putWide('\\dir'), 0, memory.putWide('ext')]);
    assert.equal(memory.wide(out), '\\dir\\.ext');
});

test('a path splits by the multibyte code page: a trail byte is no separator', ()=>{
    // A path as the guest's bytes read in the ANSI page: 0x83 is a Shift-JIS
    // lead byte, and the 0x5c after the first one its trail.
    const ansi = (/** @type {number[]} */ ...bytes)=>decodeAnsi(Uint8Array.from(bytes));
    const lead = ansi(0x83);
    const path = ansi(0x63, 0x3a, 0x5c, 0x83, 0x5c, 0x83, 0x74, 0x83, 0x67, 0x2e, 0x62, 0x69, 0x6e);
    assert.deepEqual(splitPath(path), { drive: 'c:', directory: `\\${lead}\\`,
        name: `${lead}t${lead}g`, extension: '.bin' });
    const shiftJis = (/** @type {number} */ byte)=>(byte >= 0x81 && byte <= 0x9f);
    assert.deepEqual(splitPath(path, shiftJis), { drive: 'c:', directory: '\\',
        name: `${lead}\\${lead}t${lead}g`, extension: '.bin' });
});

test('_searchenv looks here first, then in each directory the variable lists', ()=>{
    const memory = fakeMemory();
    const entries = new Set(['C:\\t\\dir1\\1.dat', 'C:\\t\\dir2\\3.dat', 'C:\\here\\h.dat']);
    const variables = /** @type {Record<string, string>} */ ({
        PATHS: 'C:\\t\\dir1;;C:\\t\\dir2', QUOTED: 'C:\\t"\\"d"i"r"1', OPEN: 'C:\\t"\\"d"i"r"1;',
    });
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: { stat: (/** @type {string} */ path)=>({ exists: entries.has(path) }),
            currentDirectory: ()=>'C:\\here' },
        getenv: name=>variables[name] ?? null,
    }));
    const out = memory.allocate(64);
    /** @param {string} file @param {string} variable */
    const search = (file, variable)=>{
        table._searchenv.handler([memory.put(file), memory.put(variable), out]);
        return memory.text(out);
    };
    assert.equal(search('3.dat', 'PATHS'), 'C:\\t\\dir2\\3.dat');
    assert.equal(search('h.dat', 'PATHS'), 'C:\\here\\h.dat');
    assert.equal(search('none', 'PATHS'), '');
    assert.equal(search('1.dat', 'QUOTED'), 'C:\\t\\dir1\\1.dat', 'the quotes dropped');
    assert.equal(search('1.dat', 'OPEN'), '', 'a semicolon inside quotes is the name\'s');
    assert.equal(table._searchenv_s.handler([memory.put('none'), memory.put('PATHS'), out, 64]),
        2);
});

test('_makepath_s writes what leaves room for a terminator and clears the first', ()=>{
    const memory = fakeMemory();
    const errno = /** @type {number[]} */ ([]);
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory, files: fakeVolume(), errno: code=>errno.push(code),
    }));
    const out = memory.allocate(32);
    const parts = [memory.put('c:'), memory.put('d\\'), memory.put('file'), memory.put('ext')];
    assert.equal(table._makepath_s.handler([0, 0, ...parts]), 22);
    assert.equal(table._makepath_s.handler([out, 0, ...parts]), 22);
    assert.deepEqual(errno, [22, 22]);
    assert.equal(table._makepath_s.handler([out, 13, ...parts]), 0);
    assert.equal(memory.text(out), 'c:d\\file.ext');
    memory.fillMemory(out, 0x58, 16);
    assert.equal(table._makepath_s.handler([out, 5, ...parts]), 34, 'ERANGE');
    assert.equal(errno.pop(), 34);
    assert.deepEqual(Array.from(memory.bytes.subarray(out, out + 6)),
        [0, 0x3a, 0x64, 0x5c, 0x58, 0x58], 'four written, the first cleared');
    memory.fillMemory(out, 0x58, 16);
    const wide = [memory.putWide('c:'), memory.putWide('dir'), memory.putWide('f'), 0];
    assert.equal(table._wmakepath_s.handler([out, 4, ...wide]), 34);
    assert.deepEqual(Array.from(memory.bytes.subarray(out, out + 8)),
        [0, 0, 0x3a, 0, 0x64, 0, 0x58, 0x58]);
    assert.equal(table._wmakepath_s.handler([out, 8, ...wide]), 0);
    assert.equal(memory.wide(out), 'c:dir\\f');
});

test('_wsearchenv_s answers as _searchenv_s does, in wide characters', ()=>{
    const memory = fakeMemory();
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: { stat: (/** @type {string} */ path)=>({ exists: path === 'C:\\t\\a.dat' }),
            currentDirectory: ()=>'C:\\here' },
        getenv: name=>(name === 'LIST' ? 'C:\\t' : null),
    }));
    const out = memory.allocate(64);
    const search = (/** @type {string} */ file, /** @type {number} */ size)=>
        table._wsearchenv_s.handler([memory.putWide(file), memory.putWide('LIST'), out, size]);
    assert.equal(search('a.dat', 32), 0);
    assert.equal(memory.wide(out), 'C:\\t\\a.dat');
    assert.equal(search('a.dat', 10), 34, 'ten characters leave no room for the terminator');
    assert.equal(memory.wide(out), '');
    assert.equal(search('b.dat', 32), 2);
    assert.equal(table._wsearchenv_s.handler([0, memory.putWide('LIST'), out, 32]), 22);
});

test('_wsplitpath splits as _splitpath does, in UTF-16, every unit a character', ()=>{
    const { memory, table } = build();
    const [drive, directory, name, extension] = [0, 1, 2, 3].map(()=>memory.allocate(128));
    table._wsplitpath.handler([memory.putWide('C:\\\u30b2\u30fc\u30e0\\war.\u6587'),
        drive, directory, name, extension]);
    assert.deepEqual([drive, directory, name, extension].map(at=>memory.wide(at)),
        ['C:', '\\\u30b2\u30fc\u30e0\\', 'war', '.\u6587']);
    // A unit whose low byte is a backslash's is no separator in UTF-16.
    table._wsplitpath.handler([memory.putWide('a\u015cb.txt'), 0, directory, name, 0]);
    assert.equal(memory.wide(directory), '');
    assert.equal(memory.wide(name), 'a\u015cb');
});

test('_wfullpath resolves as _fullpath does, its size in characters', ()=>{
    const { memory, table } = build();
    const allocated = table._wfullpath.handler([0, memory.putWide('data\\..\\\u3042'), 0]);
    assert.equal(memory.wide(allocated), 'C:\\game\\\u3042');
    const buffer = memory.allocate(64);
    assert.equal(table._wfullpath.handler([buffer, memory.putWide('x'), 10]), buffer,
        'C:\\game\\x and its terminator are ten characters');
    assert.equal(memory.wide(buffer), 'C:\\game\\x');
    assert.equal(table._wfullpath.handler([buffer, memory.putWide('x'), 9]), 0);
});

test('_chmod takes a path that exists and is ENOENT for one that does not', ()=>{
    const { memory, table } = build();
    assert.equal(table._chmod.handler([memory.put('C:\\game\\data.mpq'), 0x80]), 0);
    assert.equal(table._chmod.handler([memory.put('C:\\game\\none.mpq'), 0x80]), -1);
});

test('_findfirst lists "." and ".." first in a folder, as the FindFirstFile it wraps does', ()=>{
    const { memory, table, data, found } = finder();
    const handle = table._findfirst.handler([memory.put('C:\\game\\*'), data]);
    assert.equal(found().name, '.');
    assert.equal(found().attrib & 0x10, 0x10, 'a directory');
    assert.equal(table._findnext.handler([handle, data]), 0);
    assert.equal(found().name, '..');
    assert.equal(table._findnext.handler([handle, data]), 0);
    assert.notEqual(found().name, '..', 'then what the folder holds');
});

test('_wmktemp makes a wide template\'s name as _mktemp makes a narrow one', ()=>{
    const memory = fakeMemory();
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: { stat: ()=>({ exists: false }), currentDirectory: ()=>'C:\\here' },
    }));
    const at = memory.putWide('tmpXXXXXX');
    assert.equal(table._wmktemp.handler([at]), at);
    assert.match(memory.wide(at), /^tmpa\d{5}$/);
    const short = memory.putWide('tmpXX');
    assert.equal(table._wmktemp.handler([short]), 0);
    assert.equal(memory.wide(short), 'tmpXX');
});

test('_mktemp fills six closing X\'s with a free letter and digits, or answers null', ()=>{
    // Wine's msvcrt test_mktemp: five X's, a letter after them, no X's at all fail.
    const memory = fakeMemory();
    const taken = new Set();
    const table = /** @type {Record<string, any>} */ (createPathFunctions({
        ...memory,
        files: { stat: (/** @type {string} */ path)=>({ exists: taken.has(path) }),
            currentDirectory: ()=>'C:\\here' },
    }));
    for (const template of ['a', 'testXXXXX', 'testXXXXXXa'])
    {
        const at = memory.put(template);
        assert.equal(table._mktemp.handler([at]), 0, template);
        assert.equal(memory.text(at), template, 'left as it was');
    }
    const first = memory.put('testXXXXXX');
    assert.equal(table._mktemp.handler([first]), first);
    assert.match(memory.text(first), /^testa\d{5}$/);
    taken.add(memory.text(first));
    const second = memory.put('testXXXXXX');
    table._mktemp.handler([second]);
    assert.match(memory.text(second), /^testb\d{5}$/, 'the next letter while a name is taken');
    const stars = memory.put('**XXXXXX');
    assert.equal(table._mktemp.handler([stars]), stars);
});

test('at 64 bits past 4 GiB: a buffer whose low dword is zero is a buffer, and each path is'
    + ' read and written where it lies', ()=>{
    // A wide window's block at 0x100000000: its low dword alone is null, and
    // every other address in it names another place 4 GiB below.
    const base = 2 ** 32;
    const bytes = new Uint8Array(0x1000);
    const guest = guestWindow(bytes, { base, pointerSize: 8 });
    const table = /** @type {Record<string, any>} */ (createPathFunctions({ guest,
        files: fakeVolume(), allocate: ()=>base + 0x800, errno: ()=>{} }));
    guest.writeAnsi(base + 0x100, 'C:\\game\\war.exe');
    table._splitpath.handler([base + 0x100, base, base + 0x20, base + 0x40, base + 0x60]);
    assert.deepEqual([0, 0x20, 0x40, 0x60].map(at=>guest.cstr(base + at, 64)),
        ['C:', '\\game\\', 'war', '.exe'], 'the drive into the block at its very start');

    guest.writeWide(base + 0x200, 'D:\\maps\\one.map');
    assert.equal(table._wsplitpath_s.handler([base + 0x200, base, 8, base + 0x20, 32,
        base + 0x60, 16, base + 0x80, 16]), 0);
    assert.deepEqual([0, 0x20, 0x60, 0x80].map(at=>guest.wstr(base + at, 64)),
        ['D:', '\\maps\\', 'one', '.map']);

    guest.writeAnsi(base + 0x2a0, 'C');
    guest.writeAnsi(base + 0x2c0, 'save');
    assert.equal(table._makepath_s.handler([base, 64, base + 0x2a0, 0, base + 0x2c0, 0]), 0);
    assert.equal(guest.cstr(base, 64), 'C:save');

    assert.equal(table._wtempnam.handler([0, 0]), base + 0x800, 'its name, allocated');
    assert.match(guest.wstr(base + 0x800, 256), /^C:\\game\\/);
    guest.writeWide(base + 0x300, 'C:\\game\\data.mpq');
    assert.equal(table._waccess.handler([base + 0x300, 0]), 0, 'a wide path read whole');
});

test('in a 64-bit process _findfirst is _findfirst64i32 and _findfirsti64 _findfirst64: time_t'
    + ' whole', ()=>{
    // A 64-bit msvcrt.dll's time_t is an __int64, so its _finddata_t is
    // _finddata64i32_t (times at 8, 16 and 24, the size a dword at 32, the
    // name at 36) and its _finddatai64_t __finddata64_t (the size whole at
    // 32, the name at 40); the wide forms the same with wide names.
    const base = 2 ** 32;
    const bytes = new Uint8Array(0x1000);
    const view = new DataView(bytes.buffer);
    const guest = guestWindow(bytes, { base, pointerSize: 8 });
    // A time past 2038, which only a 64-bit time_t holds.
    const written = Date.UTC(2040, 0, 1);
    const files = fakeFiles({ 'C:\\game\\a.dat': new Uint8Array(3) },
        { directories: ['C:\\', 'C:\\game'], modified: written });
    const table = /** @type {Record<string, any>} */ (createPathFunctions({ guest, files, allocate: ()=>0,
        errno: ()=>{} }));
    guest.writeAnsi(base + 0x800, 'C:\\game\\*.dat');
    guest.writeWide(base + 0x900, 'C:\\game\\*.dat');
    const seconds = BigInt(written / 1000);
    /** @param {string} name @param {number} pattern @param {number} size @param {number} at */
    const found = (name, pattern, size, at)=>{
        bytes.fill(0xcc, 0, 0x300);
        assert.notEqual(table[name].handler([base + pattern, base]), -1, name);
        assert.deepEqual([8, 16, 24].map(time=>view.getBigInt64(time, true)),
            [seconds, seconds, seconds], `${name}: the three times whole`);
        assert.equal(size === 8 ? view.getBigUint64(32, true) : BigInt(view.getUint32(32, true)),
            3n, `${name}: the size`);
        return at;
    };
    assert.equal(guest.cstr(base + found('_findfirst', 0x800, 4, 36), 16), 'a.dat');
    assert.equal(guest.cstr(base + found('_findfirsti64', 0x800, 8, 40), 16), 'a.dat');
    assert.equal(guest.wstr(base + found('_wfindfirst', 0x900, 4, 36), 32), 'a.dat');
    assert.equal(guest.wstr(base + found('_wfindfirsti64', 0x900, 8, 40), 32), 'a.dat');
    assert.equal(bytes[40 + 2 * 260], 0xcc, 'nothing past __wfinddata64_t\'s 560 bytes');
});
