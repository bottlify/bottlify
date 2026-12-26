/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    IOINFO_LAYOUTS, UNIVERSAL_STATS, createDescriptors, createIoFunctions, ioinfoExport,
} from './io.js';
import { fakeHandles, fakeMemory, fakeVolume } from './harness.test.js';
import { guestWindow } from './guest-window.fixture.js';
import { heapGuest } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { liesIn } from '../../../system/buffer-now.js';

const O_RDONLY = 0x0000;
const O_WRONLY = 0x0001;
const O_RDWR = 0x0002;
const O_APPEND = 0x0008;
const O_TEMPORARY = 0x0040;
const O_CREAT = 0x0100;
const O_TRUNC = 0x0200;
const O_EXCL = 0x0400;
const O_TEXT = 0x4000;
const O_BINARY = 0x8000;
const O_WTEXT = 0x10000;
const O_U16TEXT = 0x20000;
const O_U8TEXT = 0x40000;

const SEEK_SET = 0;
const SEEK_CUR = 1;
const SEEK_END = 2;

const ENOENT = 2;
const EBADF = 9;
const EACCES = 13;
const EEXIST = 17;
const EINVAL = 22;

/** Wine's msvcrt test_file_write_read: the same two lines, LF and CR LF. */
const MYTEXT = 'This is test_file_write_read\nsecond line\n';
const DOSTEXT = 'This is test_file_write_read\r\nsecond line\r\n';

/** @param {string} text */
const bytesOf = text=>Uint8Array.from(text, character=>character.charCodeAt(0));

/**
 * @param {Record<string, Uint8Array>} [contents]
 * @param {{ late?: boolean, fmode?: number }} [options]
 */
function build(contents = {}, { late = false, fmode = 0 } = {}){
    const memory = fakeMemory();
    const files = fakeVolume(contents, {
        late, directories: ['C:\\', 'C:\\game'], modified: Date.UTC(2001, 0, 2),
    });
    /** @type {number[]} */
    const errno = [];
    /** @type {[number, string][]} */
    const console = [];
    const descriptors = createDescriptors({
        files, errno: code=>errno.push(code), fmode: ()=>fmode,
        write: (handle, text)=>console.push([handle, text]),
        guest: memory.guest, heap: { allocate: memory.allocate, free: ()=>true },
    });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({
        ...memory, files, errno: code=>errno.push(code),
    }, descriptors));
    /** @param {string} path @param {number} flags */
    const open = (path, flags)=>fns._open.handler([memory.put(path), flags, 0x180]);
    const buffer = memory.allocate(256);
    /** @param {number} fd @param {number} count */
    const read = (fd, count)=>{
        const got = fns._read.handler([fd, buffer, count]);
        return got < 0 ? got : String.fromCharCode(...memory.bytes.subarray(buffer, buffer + got));
    };
    /** @param {number} fd */
    const tell = fd=>fns._lseek.handler([fd, 0, SEEK_CUR]);
    return { memory, files, fns, errno, console, descriptors, open, read, tell, buffer };
}

test('a descriptor opens, writes, seeks, reads and closes, numbered from 3', ()=>{
    const { memory, files, fns, open, read, tell } = build();
    const fd = open('C:\\game\\new.bin', O_CREAT | O_TRUNC | O_BINARY | O_RDWR);
    assert.equal(fd, 3, 'the lowest number above the console\'s three');
    assert.equal(open('C:\\game\\new.bin', O_RDONLY | O_BINARY), 4);

    assert.equal(fns._write.handler([fd, memory.put(DOSTEXT), DOSTEXT.length]), DOSTEXT.length);
    assert.equal(String.fromCharCode(...files.files['C:\\game\\new.bin']), DOSTEXT,
        'a binary write stores the bytes as they are');
    assert.equal(tell(fd), DOSTEXT.length);
    assert.equal(fns._lseek.handler([fd, 5, SEEK_SET]), 5);
    assert.equal(fns._lseek.handler([fd, -3, SEEK_END]), DOSTEXT.length - 3);
    assert.equal(fns._lseek.handler([fd, 1, SEEK_CUR]), DOSTEXT.length - 2);
    assert.equal(read(fd, 16), '\r\n', 'a binary read leaves CR LF alone');
    assert.equal(read(fd, 16), '', 'at the end');

    assert.equal(fns._close.handler([fd]), 0);
    assert.deepEqual(files.closed, ['C:\\game\\new.bin']);
    assert.equal(open('C:\\game\\new.bin', O_RDONLY), 3, 'a closed number is used again');
});

test('a file opened _O_TEMPORARY is removed when its descriptor closes', ()=>{
    const { memory, files, fns, open } = build({ 'C:\\game\\keep.bin': bytesOf('k') });
    const fd = open('C:\\game\\scratch.tmp', O_CREAT | O_RDWR | O_BINARY | O_TEMPORARY);
    assert.equal(fns._write.handler([fd, memory.put('abc'), 3]), 3);
    assert.equal(fns._lseek.handler([fd, 0, SEEK_SET]), 0, 'it is a file like any other');
    assert.ok(files.files['C:\\game\\scratch.tmp']);
    assert.equal(fns._close.handler([fd]), 0);
    assert.equal(files.files['C:\\game\\scratch.tmp'], undefined);

    const kept = open('C:\\game\\keep.bin', O_RDONLY);
    fns._close.handler([kept]);
    assert.ok(files.files['C:\\game\\keep.bin'], 'a file opened without it stays');
});

test('the end of the process closes every descriptor, and a temporary file goes with it', ()=>{
    // Windows closes every handle a process held when it ends, however it
    // ends, which is when a file opened to be deleted on close is.
    const { memory, files, fns, descriptors, open, console } = build();
    const scratch = open('C:\\game\\scratch.tmp', O_CREAT | O_RDWR | O_TEMPORARY);
    open('C:\\game\\kept.bin', O_CREAT | O_RDWR);
    fns._write.handler([scratch, memory.put('x'), 1]);

    descriptors.closeAll();
    assert.equal(files.files['C:\\game\\scratch.tmp'], undefined);
    assert.ok(files.files['C:\\game\\kept.bin']);
    assert.deepEqual([...files.closed].sort(), ['C:\\game\\kept.bin', 'C:\\game\\scratch.tmp']);
    assert.equal(fns._write.handler([scratch, memory.put('y'), 1]), -1);
    assert.equal(fns._write.handler([1, memory.put('still'), 5]), 5, 'the console stays');
    assert.deepEqual(console, [[2, 'still']]);
});

test('bytes written to the console read in the ANSI page, as WriteFile\'s to it do', ()=>{
    // 0x80 is the euro sign there, 0x99 the trade mark and 0x97 an em dash.
    const { memory, fns, console } = build();
    const text = memory.allocate(4);
    memory.writeMemory(text, Uint8Array.of(0x80, 0x99, 0x97, 0xe9));
    assert.equal(fns._write.handler([1, text, 4]), 4);
    assert.deepEqual(console, [[2, '€™—é']]);
});

test('_open says why it failed', ()=>{
    const { memory, fns, errno, open } = build({ 'C:\\game\\data.bin': bytesOf('x') });

    assert.equal(open('C:\\game\\none.bin', O_RDONLY), -1);
    assert.equal(open('C:\\game\\data.bin', O_CREAT | O_EXCL | O_WRONLY), -1);
    assert.equal(open('C:\\game', O_RDONLY), -1, 'a directory is not a file');
    assert.equal(open('C:\\game\\data.bin', 3), -1, 'not an access mode');
    assert.equal(fns._open.handler([0, O_RDONLY, 0]), -1);
    assert.deepEqual(errno, [ENOENT, EEXIST, EACCES, EINVAL, EINVAL]);
    assert.equal(fns._open.handler([memory.put('C:\\game\\data.bin'), O_RDONLY, 0]), 3);
});

test('a number that is not open, or not open that way, is EBADF', ()=>{
    // Wine's msvcrt test_readmode: reading a descriptor opened write-only.
    const { memory, fns, errno, open } = build({ 'C:\\game\\data.bin': bytesOf('abc') });
    const writeOnly = open('C:\\game\\data.bin', O_WRONLY);
    const readOnly = open('C:\\game\\data.bin', O_RDONLY);
    const scratch = memory.allocate(8);

    assert.equal(fns._read.handler([writeOnly, scratch, 1]), -1);
    assert.equal(fns._write.handler([readOnly, scratch, 1]), -1);
    assert.equal(fns._read.handler([77, scratch, 1]), -1);
    assert.equal(fns._write.handler([77, scratch, 1]), -1);
    assert.equal(fns._lseek.handler([77, 0, SEEK_SET]), -1);
    assert.equal(fns._close.handler([77]), -1);
    assert.equal(fns._fstat.handler([77, scratch]), -1);
    assert.deepEqual(errno.splice(0), Array(7).fill(EBADF));

    assert.equal(fns._lseek.handler([readOnly, -1, SEEK_SET]), -1, 'before the start');
    assert.equal(fns._lseek.handler([readOnly, 0, 7]), -1, 'no such origin');
    assert.deepEqual(errno, [EINVAL, EINVAL]);
});

test('a text-mode _write puts CR before each LF and answers with the caller\'s count', ()=>{
    const { memory, files, fns, open } = build();
    const fd = open('C:\\game\\t.txt', O_CREAT | O_TRUNC | O_TEXT | O_RDWR);
    assert.equal(fns._write.handler([fd, memory.put(MYTEXT), MYTEXT.length]), MYTEXT.length);
    assert.equal(String.fromCharCode(...files.files['C:\\game\\t.txt']), DOSTEXT);
    fns._close.handler([fd]);
});

test('_read copies what it reads once: binary straight to the buffer, text folded in place', ()=>{
    const { files, open, read, tell } = build({
        'C:\\game\\b.bin': bytesOf(DOSTEXT), 'C:\\game\\t.txt': bytesOf(DOSTEXT),
    });
    /** @type {Uint8Array[]} */
    const answered = [];
    const plain = files.read;
    files.read = (/** @type {string} */ node, /** @type {number} */ at,
        /** @type {number} */ length)=>
    {
        const bytes = /** @type {Uint8Array<ArrayBuffer>} */ (plain(node, at, length));
        answered.push(bytes);
        return bytes;
    };

    const binary = open('C:\\game\\b.bin', O_RDONLY | O_BINARY);
    assert.equal(read(binary, 10), DOSTEXT.slice(0, 10));
    assert.equal(tell(binary), 10);
    assert.equal(answered.length, 0,
        'a binary read goes from the volume to the buffer, no array of its own');

    const text = open('C:\\game\\t.txt', O_RDONLY | O_TEXT);
    assert.equal(read(text, 256), MYTEXT);
    assert.equal(answered.length, 1);
    assert.equal(String.fromCharCode(...answered[0].subarray(0, MYTEXT.length)), MYTEXT,
        'the volume\'s answer is the one folded, no second array');
});

test('a text-mode _read folds CR LF to LF, and a CR last in the read looks one further', ()=>{
    // Every case is one of Wine's msvcrt test_file_write_read.
    const { fns, open, read, tell } = build({ 'C:\\game\\t.txt': bytesOf(DOSTEXT) });
    const fd = open('C:\\game\\t.txt', O_RDONLY | O_TEXT);

    assert.equal(read(fd, 256), MYTEXT);
    fns._lseek.handler([fd, 0, SEEK_SET]);
    assert.equal(read(fd, MYTEXT.length), MYTEXT.slice(0, -1),
        'the file\'s first 41 bytes are 40 once folded');

    fns._lseek.handler([fd, 0, SEEK_SET]);
    let single = '';
    for (let at = 0; at < MYTEXT.length; at++)
    {
        single += read(fd, 1);
    }
    assert.equal(single, MYTEXT, 'a one-byte read at a CR reads its LF instead');
    assert.equal(read(fd, 1), '');

    fns._lseek.handler([fd, -1, SEEK_END]);
    assert.equal(read(fd, 256), '\n');
    fns._lseek.handler([fd, -2, SEEK_END]);
    assert.equal(read(fd, 256), '\n');
    fns._lseek.handler([fd, -2, SEEK_END]);
    assert.equal(read(fd, 1), '\n');
    assert.equal(read(fd, 1), '');

    fns._lseek.handler([fd, -3, SEEK_END]);
    assert.equal(read(fd, 1), 'e');
    assert.equal(tell(fd), 41);
    fns._lseek.handler([fd, -3, SEEK_END]);
    assert.equal(read(fd, 2), 'e', 'the CR is dropped and its LF left for the next read');
    assert.equal(tell(fd), 42);
    assert.equal(read(fd, 2), '\n');
    fns._lseek.handler([fd, -3, SEEK_END]);
    assert.equal(read(fd, 3), 'e\n');
    assert.equal(tell(fd), 43);
});

test('in text mode a lone CR is itself, and a ^Z ends the data until a seek', ()=>{
    const { open, read, fns } = build({
        'C:\\game\\cr.txt': bytesOf('\r\r\n'),
        'C:\\game\\z.txt': bytesOf('foo\x1abar'),
        'C:\\game\\end.txt': bytesOf('ab\r'),
    });
    assert.equal(read(open('C:\\game\\cr.txt', O_RDONLY | O_TEXT), 16), '\r\n',
        'CR CR LF reads as CR LF');
    assert.equal(read(open('C:\\game\\end.txt', O_RDONLY | O_TEXT), 16), 'ab\r',
        'a CR at the end of the file stays');

    const fd = open('C:\\game\\z.txt', O_RDONLY | O_TEXT);
    assert.equal(read(fd, 16), 'foo');
    assert.equal(read(fd, 16), '', 'nothing after the ^Z');
    fns._lseek.handler([fd, 0, SEEK_SET]);
    assert.equal(read(fd, 2), 'fo', 'a seek reads again');
    assert.equal(read(open('C:\\game\\z.txt', O_RDONLY | O_BINARY), 16), 'foo\x1abar',
        'binary mode has no end-of-data byte');
});

test('with neither mode named a descriptor is text, unless _fmode says binary', ()=>{
    const contents = { 'C:\\game\\t.txt': bytesOf(DOSTEXT) };
    const text = build({ ...contents });
    assert.equal(text.read(text.open('C:\\game\\t.txt', O_RDONLY), 256), MYTEXT);

    const binary = build({ ...contents }, { fmode: O_BINARY });
    assert.equal(binary.read(binary.open('C:\\game\\t.txt', O_RDONLY), 256), DOSTEXT);
    assert.equal(binary.read(binary.open('C:\\game\\t.txt', O_RDONLY | O_TEXT), 256), MYTEXT,
        'and a mode named wins over it');
});

test('an appending descriptor starts at 0 and writes at the end', ()=>{
    // Wine's msvcrt test_file_write_read: tell() is 0 right after the open.
    const { memory, files, fns, open, read, tell } = build({
        'C:\\game\\log.txt': bytesOf('abc'),
    });
    const fd = open('C:\\game\\log.txt', O_APPEND | O_RDWR | O_BINARY);
    assert.equal(tell(fd), 0);
    assert.equal(read(fd, 1), 'a');
    assert.equal(fns._write.handler([fd, memory.put('de'), 2]), 2);
    assert.equal(String.fromCharCode(...files.files['C:\\game\\log.txt']), 'abcde');
    assert.equal(tell(fd), 5);
});

test('a read whose bytes are still on their way answers when they arrive', async()=>{
    const { open, fns, memory, buffer } = build({ 'C:\\game\\t.txt': bytesOf(DOSTEXT) },
        { late: true });
    const fd = open('C:\\game\\t.txt', O_RDONLY | O_TEXT);
    const answer = fns._read.handler([fd, buffer, 2]);
    assert.equal(typeof answer.then, 'function');
    assert.equal(await answer, 2);
    fns._lseek.handler([fd, 28, SEEK_SET]);
    assert.equal(await fns._read.handler([fd, buffer, 1]), 1, 'the CR waits for its LF');
    assert.equal(memory.bytes[buffer], 0x0a);
});

test('_fstat: a file is regular and read-write, the console a character device', ()=>{
    // Wine's msvcrt test_stat.
    const { memory, fns, open } = build({ 'C:\\game\\data.bin': bytesOf('12345') });
    const stat = memory.allocate(36);
    const fd = open('C:\\game\\data.bin', O_RDONLY);

    assert.equal(fns._fstat.handler([fd, stat]), 0);
    const view = new DataView(memory.bytes.buffer, stat, 36);
    assert.equal(view.getUint16(6, true), 0x8000 | 0o666, 'S_IFREG, rw for all');
    assert.equal(view.getUint32(0, true), 0, 'st_dev');
    assert.equal(view.getUint32(16, true), 0, 'st_rdev');
    assert.equal(view.getInt16(8, true), 1, 'st_nlink');
    assert.equal(view.getInt32(20, true), 5, 'st_size');
    assert.equal(view.getUint32(28, true), Date.UTC(2001, 0, 2) / 1000, 'st_mtime');

    assert.equal(fns._fstat.handler([1, stat]), 0);
    assert.equal(view.getUint16(6, true), 0x2000, 'S_IFCHR');
    assert.deepEqual([view.getUint32(0, true), view.getUint32(16, true)], [1, 1]);
});

test('_stat: device, mode and the names Windows refuses', ()=>{
    // Wine's msvcrt test_stat, for the paths the volume can stand for.
    const { memory, fns, errno } = build({
        'C:\\game\\data.bin': bytesOf('12345'), 'C:\\game\\run.exe': bytesOf('MZ'),
    });
    const stat = memory.allocate(36);
    const view = new DataView(memory.bytes.buffer, stat, 36);
    /** @param {string} path */
    const statOf = path=>fns._stat.handler([memory.put(path), stat]);

    assert.equal(statOf('C:\\game\\data.bin'), 0);
    assert.equal(view.getUint16(6, true), 0x8000 | 0o666);
    assert.deepEqual([view.getUint32(0, true), view.getUint32(16, true)], [2, 2], 'drive C');
    assert.equal(view.getInt32(20, true), 5);
    assert.deepEqual([24, 28, 32].map(at=>view.getUint32(at, true)),
        Array(3).fill(Date.UTC(2001, 0, 2) / 1000));

    assert.equal(statOf('C:\\game\\run.exe'), 0);
    assert.equal(view.getUint16(6, true), 0x8000 | 0o777, 'a program is executable');
    assert.equal(statOf('C:\\game   '), 0, 'trailing spaces are not part of the name');
    assert.equal(view.getUint16(6, true), 0x4000 | 0o777);
    assert.equal(statOf('C:\\'), 0, 'a drive\'s root');
    assert.equal(view.getUint32(0, true), 2);

    assert.equal(statOf('C:\\game\\data.bin\\'), -1, 'a file named as a directory');
    assert.equal(statOf('C:\\game\\'), -1);
    assert.equal(statOf('C:'), -1);
    assert.equal(statOf('C:\\game\\none'), -1);
    assert.deepEqual(errno, [ENOENT, ENOENT, ENOENT, ENOENT]);
});

/**
 * `struct _stati64` as msvcrt.dll lays it out: `_stat`'s fields with a 64-bit
 * size, which its alignment puts at 24, and the three 32-bit times after it.
 */
const STATI64 = { DEV: 0, MODE: 6, NLINK: 8, RDEV: 16, SIZE: 24, TIMES: [32, 36, 40], BYTES: 48 };

test('_stati64 answers as _stat does, into the record with the 64-bit size', ()=>{
    const { memory, fns, errno } = build({ 'C:\\game\\data.bin': bytesOf('12345') });
    const stat = memory.allocate(STATI64.BYTES);
    memory.writeMemory(stat, new Uint8Array(STATI64.BYTES).fill(0xcc));
    const view = new DataView(memory.bytes.buffer, stat, STATI64.BYTES);

    assert.equal(fns._stati64.handler([memory.put('C:\\game\\data.bin'), stat]), 0);
    assert.equal(view.getUint16(STATI64.MODE, true), 0x8000 | 0o666);
    assert.deepEqual([view.getUint32(STATI64.DEV, true), view.getUint32(STATI64.RDEV, true)],
        [2, 2], 'drive C');
    assert.equal(view.getInt16(STATI64.NLINK, true), 1);
    assert.equal(view.getBigInt64(STATI64.SIZE, true), 5n);
    assert.deepEqual(STATI64.TIMES.map(at=>view.getUint32(at, true)),
        Array(3).fill(Date.UTC(2001, 0, 2) / 1000));
    assert.equal(view.getUint32(20, true), 0, 'the padding before the size is written too');
    assert.equal(view.getUint32(44, true), 0, 'and after the times');

    assert.equal(fns._stati64.handler([memory.put('C:\\game\\'), stat]), -1);
    assert.equal(fns._stati64.handler([memory.put('C:\\game\\none'), stat]), -1);
    assert.equal(fns._stati64.handler([0, stat]), -1);
    assert.deepEqual(errno, [ENOENT, ENOENT, EINVAL]);
});

test('the universal runtime\'s stats take a directory with the separator after it, no file', ()=>{
    // Wine's ucrtbase:misc test__stat32.
    const { memory, fns } = build({ 'C:\\game\\data.bin': bytesOf('12345') });
    const stats = /** @type {any} */ (fns)[UNIVERSAL_STATS];
    const stat = memory.allocate(STATI64.BYTES);
    const of = (/** @type {string} */ path)=>[stats._stat32.handler([memory.put(path), stat]),
        stats._wstat32.handler([memory.putWide(path), stat])];
    assert.deepEqual(of('C:\\game\\'), [0, 0]);
    assert.deepEqual(of('C:\\game/'), [0, 0]);
    assert.deepEqual(of('C:\\'), [0, 0]);
    assert.deepEqual(of('C:\\game\\data.bin\\'), [-1, -1]);
    assert.deepEqual(of('C:\\none\\'), [-1, -1]);
    assert.deepEqual(of('C:'), [-1, -1]);
});

test('the wide stats read their path wide and answer into the same records', ()=>{
    const { memory, fns, errno } = build({ 'C:\\game\\data.bin': bytesOf('12345') });
    const stat = memory.allocate(STATI64.BYTES);
    const view = new DataView(memory.bytes.buffer, stat, STATI64.BYTES);
    assert.equal(fns._wstati64.handler([memory.putWide('C:\\game\\data.bin'), stat]), 0);
    assert.equal(view.getBigInt64(STATI64.SIZE, true), 5n);
    for (const name of ['_wstat', '_wstat64', '_wstat64i32'])
    {
        assert.equal(fns[name].handler([memory.putWide('C:\\game\\data.bin'), stat]), 0, name);
    }
    assert.equal(fns._wstat64.handler([memory.putWide('C:\\game\\none'), stat]), -1);
    assert.deepEqual(errno, [ENOENT]);
});

test('_stati64 reports a size past 4 GiB whole', ()=>{
    const memory = fakeMemory();
    const files = fakeVolume({});
    const big = 5 * 2 ** 30;
    files.stat = ()=>({ exists: true, isDirectory: false, size: big, modified: 0 });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ ...memory, files },
        createDescriptors({ files })));
    const stat = memory.allocate(STATI64.BYTES);
    assert.equal(fns._stati64.handler([memory.put('C:\\movie.bik'), stat]), 0);
    const view = new DataView(memory.bytes.buffer, stat, STATI64.BYTES);
    assert.equal(view.getBigInt64(STATI64.SIZE, true), BigInt(big));
});

/**
 * The descriptor calls with a register for the high half of an __int64
 * answer, which a program reads from EDX:EAX.
 *
 * @param {Record<string, Uint8Array>} [contents]
 */
function wide(contents = {}){
    const memory = fakeMemory();
    const files = fakeVolume(contents, { directories: ['C:\\', 'C:\\game'] });
    /** @type {number[]} */
    const errno = [];
    const registers = { edx: 0x5a5a5a5a };
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({
        ...memory, files, errno: code=>errno.push(code),
        setRegisters: values=>Object.assign(registers, values),
    }, createDescriptors({ files, errno: code=>errno.push(code) })));
    /** @param {number} eax */
    const pair = eax=>BigInt(registers.edx >>> 0) << 32n | BigInt(eax >>> 0);
    /** @param {string} path @param {number} flags */
    const open = (path, flags)=>fns._open.handler([memory.put(path), flags, 0x180]);
    return { memory, files, errno, fns, pair, open };
}

test('_lseeki64, _telli64 and _filelengthi64 answer in EDX:EAX', ()=>{
    const { files, errno, fns, pair, open } = wide({ 'C:\\game\\data.bin': bytesOf('12345') });
    const fd = open('C:\\game\\data.bin', O_RDWR | O_BINARY);

    assert.equal(pair(fns._lseeki64.handler([fd, 3, 0, SEEK_SET])), 3n);
    assert.equal(pair(fns._telli64.handler([fd])), 3n);
    assert.equal(pair(fns._lseeki64.handler([fd, -1, -1, SEEK_END])), 4n, 'a negative offset');
    assert.equal(pair(fns._lseeki64.handler([fd, 0, 1, SEEK_SET])), 0x100000000n,
        'past 4 GiB');
    assert.equal(pair(fns._telli64.handler([fd])), 0x100000000n);
    assert.equal(pair(fns._filelengthi64.handler([fd])), 5n);
    assert.equal(pair(fns._telli64.handler([fd])), 0x100000000n, 'the position stays');

    files.stat = ()=>({ exists: true, isDirectory: false, size: 5 * 2 ** 30, modified: 0 });
    assert.equal(pair(fns._filelengthi64.handler([fd])), BigInt(5 * 2 ** 30));

    for (const call of [
        ()=>fns._lseeki64.handler([77, 0, 0, SEEK_SET]),
        ()=>fns._telli64.handler([77]),
        ()=>fns._filelengthi64.handler([77]),
    ])
    {
        assert.equal(pair(call()), 0xffffffffffffffffn, '-1 as an __int64');
    }
    assert.equal(pair(fns._lseeki64.handler([fd, -1, -1, SEEK_SET])), 0xffffffffffffffffn);
    assert.deepEqual(errno, [EBADF, EBADF, EBADF, EINVAL]);
    assert.deepEqual([argBytesOf(fns._lseeki64), argBytesOf(fns._telli64),
        argBytesOf(fns._filelengthi64)], [16, 4, 4]);
});

test('_fstati64 answers as _fstat does, into the record with the 64-bit size', ()=>{
    const { memory, fns, open } = wide({ 'C:\\game\\data.bin': bytesOf('12345') });
    const stat = memory.allocate(STATI64.BYTES);
    memory.writeMemory(stat, new Uint8Array(STATI64.BYTES).fill(0xcc));
    const view = new DataView(memory.bytes.buffer, stat, STATI64.BYTES);

    assert.equal(fns._fstati64.handler([open('C:\\game\\data.bin', O_RDONLY), stat]), 0);
    assert.equal(view.getUint16(STATI64.MODE, true), 0x8000 | 0o666);
    assert.equal(view.getBigInt64(STATI64.SIZE, true), 5n);
    assert.equal(view.getUint32(44, true), 0, 'the whole record');
    assert.equal(fns._fstati64.handler([1, stat]), 0);
    assert.equal(view.getUint16(STATI64.MODE, true), 0x2000, 'the console');
    assert.equal(fns._fstati64.handler([77, stat]), -1);
});

test('without a register for the high half the __int64 calls are not exported', ()=>{
    const { fns } = build();
    assert.deepEqual([fns._lseeki64, fns._telli64, fns._filelengthi64],
        [undefined, undefined, undefined]);
    assert.notEqual(fns._fstati64, undefined, 'its answer is an int');
});

test('a stream\'s read folds text as the program reads it and consumes only that', ()=>{
    // Wine's msvcrt test_asciimode: CR CR LF is CR LF, and "foo" then ^Z is
    // three bytes and then the end.
    const { files, descriptors, open } = build({
        'C:\\game\\cr.txt': bytesOf('\r\r\nx'),
        'C:\\game\\z.txt': bytesOf('foo\x1abar'),
        'C:\\game\\lines.txt': bytesOf('one\r\ntwo\r\n'),
    });
    const text = (/** @type {Uint8Array} */ bytes)=>String.fromCharCode(...bytes);
    const cr = /** @type {any} */ (descriptors.get(open('C:\\game\\cr.txt', O_RDONLY)));
    assert.equal(text(/** @type {Uint8Array} */ (descriptors.pull(cr, 2, false))), '\r\n');
    assert.equal(cr.position, 3, 'three bytes of the file made the two');

    const z = /** @type {any} */ (descriptors.get(open('C:\\game\\z.txt', O_RDONLY)));
    assert.equal(text(/** @type {Uint8Array} */ (descriptors.pull(z, 64, false))), 'foo');
    assert.equal(text(/** @type {Uint8Array} */ (descriptors.pull(z, 64, false))), '');

    const lines = /** @type {any} */ (descriptors.get(open('C:\\game\\lines.txt', O_RDONLY)));
    const before = files.reads;
    assert.equal(text(/** @type {Uint8Array} */ (descriptors.pull(lines, 64, true))), 'one\n');
    assert.equal(lines.position, 5);
    assert.equal(text(/** @type {Uint8Array} */ (descriptors.pull(lines, 64, true))), 'two\n');
    assert.equal(lines.position, 10);
    assert.equal(files.reads - before, 1, 'the second line came from what the first read');
});

test('_setmode checks the mode, then the number, and answers with the mode it replaced', ()=>{
    // Wine's msvcrt test_setmode, for the two translations this runtime has.
    const { memory, files, fns, errno, open } = build();
    const fd = open('C:\\game\\empty1', O_CREAT | O_WRONLY);

    assert.equal(fns._setmode.handler([-2, 0]), -1);
    assert.equal(fns._setmode.handler([-2, O_TEXT]), -1);
    assert.equal(fns._setmode.handler([fd, 0xffffffff]), -1);
    assert.equal(fns._setmode.handler([fd, 0]), -1);
    assert.equal(fns._setmode.handler([fd, O_BINARY | O_TEXT]), -1);
    assert.equal(fns._setmode.handler([fd, O_WTEXT | O_U16TEXT]), -1);
    assert.deepEqual(errno.splice(0), [EINVAL, EBADF, EINVAL, EINVAL, EINVAL, EINVAL]);

    assert.equal(fns._setmode.handler([fd, O_BINARY]), O_TEXT);
    assert.equal(fns._write.handler([fd, memory.put('a\n'), 2]), 2);
    assert.equal(fns._setmode.handler([fd, O_TEXT]), O_BINARY);
    assert.equal(fns._write.handler([fd, memory.put('b\n'), 2]), 2);
    assert.equal(fns._setmode.handler([fd, O_TEXT]), O_TEXT);
    assert.equal(String.fromCharCode(...files.files['C:\\game\\empty1']), 'a\nb\r\n');
    assert.equal(fns._setmode.handler([1, O_BINARY]), O_TEXT, 'the console\'s too');
    assert.deepEqual(errno, []);
});

test('_setmode takes the Unicode translations and answers _O_WTEXT for any of them', ()=>{
    // Wine's msvcrt test_setmode, the rest of its sequence.
    const { errno, fns, open } = build();
    const fd = open('C:\\game\\empty1', O_CREAT | O_WRONLY);
    assert.equal(fns._setmode.handler([fd, O_BINARY]), O_TEXT);
    assert.equal(fns._setmode.handler([fd, O_WTEXT]), O_BINARY);
    assert.equal(fns._setmode.handler([fd, O_TEXT]), O_WTEXT);
    assert.equal(fns._setmode.handler([fd, O_U16TEXT]), O_TEXT);
    assert.equal(fns._setmode.handler([fd, O_U8TEXT]), O_WTEXT);
    assert.equal(fns._setmode.handler([fd, O_TEXT]), O_WTEXT);
    assert.deepEqual(errno, []);
});

/** @param {Uint8Array} bytes */
const hex = bytes=>[...bytes].map(byte=>byte.toString(16).padStart(2, '0')).join(' ');

test('in a Unicode mode _write takes UTF-16, writes the BOM first and LF as CR LF', ()=>{
    // Wine's msvcrt test_file_write_read: an odd count is refused, and a
    // new file starts with the BOM of the translation it was opened in.
    const { memory, files, errno, fns, open } = build();
    const utf16 = open('C:\\game\\w.txt', O_CREAT | O_TRUNC | O_WRONLY | O_WTEXT);
    assert.equal(fns._write.handler([utf16, memory.put('a'), 1]), -1);
    assert.equal(fns._write.handler([utf16, memory.put('a\0\n\0\xff\xff'), 6]), 6);
    fns._close.handler([utf16]);
    assert.equal(hex(files.files['C:\\game\\w.txt']), 'ff fe 61 00 0d 00 0a 00 ff ff');

    const utf8 = open('C:\\game\\8.txt', O_CREAT | O_TRUNC | O_WRONLY | O_U8TEXT);
    assert.equal(fns._write.handler([utf8, memory.put('a'), 1]), -1);
    assert.equal(fns._write.handler([utf8, memory.put('a\0\n\0b\0'), 6]), 6);
    fns._close.handler([utf8]);
    assert.equal(hex(files.files['C:\\game\\8.txt']), 'ef bb bf 61 0d 0a 62');
    assert.deepEqual(errno, [EINVAL, EINVAL]);
});

test('in a Unicode mode _read hands back UTF-16, the file\'s BOM saying how it is kept', ()=>{
    // Wine's msvcrt test_file_write_read, reading those files back with
    // _O_WTEXT, and a UTF-8 file of its own with a stray byte in it.
    const { memory, errno, fns, open, buffer } = build({
        'C:\\game\\w.txt': Uint8Array.of(0xff, 0xfe, 0x61, 0, 0x0d, 0, 0x0a, 0, 0xff, 0xff),
        'C:\\game\\8.txt': Uint8Array.of(0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62),
        'C:\\game\\z.txt': Uint8Array.of(0xef, 0xbb, 0xbf, 0x61, 0xc4, 0x85, 0x62, 0xc5, 0xbc,
            0x0d, 0x0d, 0x0a),
    });
    /** @param {number} fd @param {number} count */
    const read = (fd, count)=>{
        const got = fns._read.handler([fd, buffer, count]);
        return got < 0 ? got : hex(memory.bytes.subarray(buffer, buffer + got));
    };

    const utf16 = open('C:\\game\\w.txt', O_RDONLY | O_WTEXT);
    assert.equal(read(utf16, 3), -1);
    assert.deepEqual(errno.splice(0), [EINVAL]);
    assert.equal(read(utf16, 256), '61 00 0a 00 ff ff');

    const utf8 = open('C:\\game\\8.txt', O_RDONLY | O_WTEXT);
    assert.equal(read(utf8, 256), '61 00 0a 00 62 00');
    fns._lseek.handler([utf8, 6, SEEK_SET]);
    assert.equal(read(utf8, 2), '62 00');

    const mixed = open('C:\\game\\z.txt', O_RDONLY | O_WTEXT);
    assert.equal(read(mixed, 256), '61 00 05 01 62 00 7c 01 0d 00 0a 00');
    fns._lseek.handler([mixed, 5, SEEK_SET]);
    assert.equal(read(mixed, 256), 'fd ff 62 00 7c 01 0d 00 0a 00',
        'a byte that begins nothing is U+FFFD');
    assert.deepEqual(errno, []);
});

test('a file opened in a Unicode mode only to append to is added to as its mark says', ()=>{
    // "If _open is called with _O_WRONLY | _O_APPEND (append mode) and
    // _O_WTEXT, _O_U16TEXT, or _O_U8TEXT, it first tries to open the file for
    // reading and writing, read the BOM, then reopen it for writing only."
    const { memory, files, fns, open, errno } = build({
        'C:\\game\\w.txt': Uint8Array.of(0xff, 0xfe, 0x61, 0),
    });
    const fd = open('C:\\game\\w.txt', O_WRONLY | O_APPEND | O_U8TEXT);
    assert.equal(fns._write.handler([fd, memory.put('\u263a&'), 2]), 2);
    assert.equal(fns._read.handler([fd, memory.allocate(2), 2]), -1, 'still only to write');
    fns._close.handler([fd]);
    assert.equal(hex(files.files['C:\\game\\w.txt']), 'ff fe 61 00 3a 26');
    assert.deepEqual(errno, [EBADF]);
});

test('a Unicode open waits for the file\'s mark while its bytes are on their way', async()=>{
    const { fns, open, memory, buffer } = build({
        'C:\\game\\w.txt': Uint8Array.of(0xff, 0xfe, 0x61, 0, 0x0d, 0, 0x0a, 0),
    }, { late: true });
    const opening = open('C:\\game\\w.txt', O_RDONLY | O_U8TEXT);
    assert.equal(typeof opening.then, 'function', 'the caller parks on it');
    const fd = await opening;
    assert.equal(await fns._read.handler([fd, buffer, 8]), 4);
    assert.equal(hex(memory.bytes.subarray(buffer, buffer + 4)), '61 00 0a 00',
        'read the way the mark says, from past it');
});

test('a console descriptor in a Unicode mode writes the characters its UTF-16 spells', ()=>{
    const { memory, fns, console } = build();
    assert.equal(fns._setmode.handler([1, O_U16TEXT]), O_TEXT);
    assert.equal(fns._write.handler([1, memory.put('h\0\xe9\0\n\0'), 6]), 6);
    assert.deepEqual(console, [[2, 'h\xe9\n']]);
});

test('_tell is where the next byte goes, counted in the file\'s own bytes', ()=>{
    // Wine's msvcrt test__creat: "a\nb\n" is six bytes written in text mode.
    const { memory, fns, errno, open } = build();
    const text = open('C:\\game\\text.tst', O_CREAT | O_RDWR | O_TEXT);
    fns._write.handler([text, memory.put('a\nb\n'), 4]);
    assert.equal(fns._tell.handler([text]), 6);
    const binary = open('C:\\game\\binary.tst', O_CREAT | O_RDWR | O_BINARY);
    fns._write.handler([binary, memory.put('a\nb\n'), 4]);
    assert.equal(fns._tell.handler([binary]), 4);
    fns._lseek.handler([binary, 1, SEEK_SET]);
    assert.equal(fns._tell.handler([binary]), 1);

    assert.equal(fns._tell.handler([77]), -1);
    assert.deepEqual(errno, [EBADF]);
});

test('_eof is 1 at the end of the file, 0 before it, and -1 for a number not open', ()=>{
    const { fns, errno, open, read } = build({
        'C:\\game\\two.bin': bytesOf('ab'), 'C:\\game\\z.txt': bytesOf('a\x1ab'),
    });
    const fd = open('C:\\game\\two.bin', O_RDONLY | O_BINARY);
    assert.equal(fns._eof.handler([fd]), 0);
    read(fd, 1);
    assert.equal(fns._eof.handler([fd]), 0);
    read(fd, 1);
    assert.equal(fns._eof.handler([fd]), 1);
    fns._lseek.handler([fd, 10, SEEK_SET]);
    assert.equal(fns._eof.handler([fd]), 1, 'past the end is at it');

    const z = open('C:\\game\\z.txt', O_RDONLY | O_TEXT);
    assert.equal(read(z, 16), 'a');
    assert.equal(fns._eof.handler([z]), 1, 'a ^Z ends the data a read will see');

    assert.equal(fns._eof.handler([77]), -1);
    assert.deepEqual(errno, [EBADF]);
});

test('_filelength is the size of the file, and leaves the position where it was', ()=>{
    const { fns, errno, open, tell } = build({ 'C:\\game\\five.bin': bytesOf('12345') });
    const fd = open('C:\\game\\five.bin', O_RDONLY);
    fns._lseek.handler([fd, 2, SEEK_SET]);
    assert.equal(fns._filelength.handler([fd]), 5);
    assert.equal(tell(fd), 2);
    assert.equal(fns._filelength.handler([77]), -1);
    assert.deepEqual(errno, [EBADF]);
});

/** @param {Record<string, Uint8Array>} [contents] */
function withHandles(contents = {}){
    const memory = fakeMemory();
    const files = fakeVolume(contents, { directories: ['C:\\', 'C:\\game'] });
    const handles = fakeHandles(files);
    /** @type {number[]} */
    const errno = [];
    /** @type {[number, string][]} */
    const console = [];
    /** @type {string[]} */
    const divergences = [];
    const descriptors = createDescriptors({
        files, handles, errno: code=>errno.push(code),
        write: (handle, text)=>console.push([handle, text]),
    });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({
        ...memory, files, errno: code=>errno.push(code), divergence: api=>divergences.push(api),
    }, descriptors));
    /** @param {string} path @param {number} flags */
    const open = (path, flags)=>fns._open.handler([memory.put(path), flags, 0x180]);
    /** @param {string} name */
    const text = name=>String.fromCharCode(...files.files[name]);
    return { memory, files, handles, errno, console, divergences, fns, open, text };
}

const INVALID_HANDLE_VALUE = -1;

test('_get_osfhandle hands out a kernel32 handle standing at the descriptor\'s position', ()=>{
    // Wine's msvcrt test_get_osfhandle: what is written through the handle
    // is in the file, and a descriptor closed has no handle.
    const { memory, handles, errno, fns, open, text, files } = withHandles();
    const fd = open('C:\\game\\t_get_osfhandle', O_CREAT | O_RDWR | O_BINARY);
    const handle = fns._get_osfhandle.handler([fd]);
    assert.notEqual(handle, INVALID_HANDLE_VALUE);
    assert.equal(fns._get_osfhandle.handler([fd]), handle, 'the same one every time');

    const file = handles.file(handle);
    file.position += files.write(file.node, file.position, bytesOf('bar'));
    assert.equal(text('C:\\game\\t_get_osfhandle'), 'bar');
    assert.equal(fns._tell.handler([fd]), 3, 'a write through the handle moved the descriptor');
    fns._lseek.handler([fd, 1, SEEK_SET]);
    assert.equal(file.position, 1, 'and a seek of the descriptor moves the handle');
    assert.equal(fns._write.handler([fd, memory.put('X'), 1]), 1);
    assert.equal(text('C:\\game\\t_get_osfhandle'), 'bXr');

    assert.equal(fns._close.handler([fd]), 0);
    assert.equal(handles.file(handle), null, 'closing the descriptor closed the handle');
    assert.deepEqual(files.closed, ['C:\\game\\t_get_osfhandle'], 'and the file, once');
    assert.equal(fns._get_osfhandle.handler([fd]), INVALID_HANDLE_VALUE);
    assert.deepEqual(errno, [EBADF]);
});

test('_get_osfhandle of the console\'s three is the standard handle each stands for', ()=>{
    const { fns } = withHandles();
    assert.deepEqual([0, 1, 2].map(fd=>fns._get_osfhandle.handler([fd])), [1, 2, 3]);
});

test('_open_osfhandle makes a descriptor of a handle, which _close closes', ()=>{
    // Wine's msvcrt test__open_osfhandle: INVALID_HANDLE_VALUE and a handle
    // closed already are EBADF; the descriptor is binary unless told text.
    const { memory, handles, errno, fns, text } = withHandles({
        'C:\\game\\open_osfhandle.tst': new Uint8Array(0),
    });
    assert.equal(fns._open_osfhandle.handler([INVALID_HANDLE_VALUE, 0]), -1);
    assert.deepEqual(errno.splice(0), [EBADF]);

    const handle = handles.create('C:\\game\\open_osfhandle.tst', false, true);
    const fd = fns._open_osfhandle.handler([handle, 0]);
    assert.ok(fd > 2);
    assert.equal(fns._get_osfhandle.handler([fd]), handle);
    assert.equal(fns._write.handler([fd, memory.put('a\n'), 2]), 2);
    assert.equal(text('C:\\game\\open_osfhandle.tst'), 'a\n', 'binary');
    assert.equal(handles.file(handle).position, 2, 'the handle moved with the descriptor');
    assert.equal(fns._read.handler([fd, memory.allocate(4), 1]), -1, 'the handle\'s access');
    assert.equal(fns._close.handler([fd]), 0);
    assert.equal(handles.file(handle), null);
    assert.equal(fns._open_osfhandle.handler([handle, 0]), -1);
    assert.deepEqual(errno.splice(0), [EBADF, EBADF]);

    const textual = fns._open_osfhandle.handler(
        [handles.create('C:\\game\\open_osfhandle.tst'), O_TEXT | O_APPEND]);
    assert.equal(fns._write.handler([textual, memory.put('b\n'), 2]), 2);
    assert.equal(text('C:\\game\\open_osfhandle.tst'), 'a\nb\r\n', 'text, at the end');
    assert.deepEqual(errno, []);
});

test('two descriptors on one handle: the first _close closes it, the second fails', ()=>{
    // Wine's msvcrt test_close.
    const { handles, errno, fns } = withHandles({ 'C:\\game\\fdopen.tst': new Uint8Array(0) });
    const handle = handles.create('C:\\game\\fdopen.tst');
    const fd1 = fns._open_osfhandle.handler([handle, 0]);
    const fd2 = fns._open_osfhandle.handler([handle, 0]);
    assert.notEqual(fd1, fd2);
    assert.deepEqual([fd1, fd2].map(fd=>fns._get_osfhandle.handler([fd])), [handle, handle]);
    assert.equal(fns._close.handler([fd1]), 0);
    assert.equal(handles.file(handle), null);
    assert.equal(fns._close.handler([fd2]), -1);
    assert.equal(fns._close.handler([fd1]), -1);
    assert.deepEqual(errno, [EBADF, EBADF]);
});

test('a descriptor whose handle the program closed itself answers EBADF', ()=>{
    const { memory, handles, errno, fns, open, files } = withHandles();
    const fd = open('C:\\game\\closed.bin', O_CREAT | O_RDWR);
    handles.close(fns._get_osfhandle.handler([fd]));
    assert.equal(fns._read.handler([fd, memory.allocate(4), 1]), -1);
    assert.equal(fns._write.handler([fd, memory.put('x'), 1]), -1);
    assert.equal(fns._close.handler([fd]), -1);
    assert.deepEqual(errno, [EBADF, EBADF, EBADF]);
    assert.deepEqual(files.closed, ['C:\\game\\closed.bin'], 'the file closed once, not twice');
});

test('_open_osfhandle of a standard handle is a descriptor on the console', ()=>{
    const { memory, console, fns } = withHandles();
    const fd = fns._open_osfhandle.handler([2, O_TEXT]);
    assert.ok(fd > 2);
    assert.equal(fns._write.handler([fd, memory.put('hi'), 2]), 2);
    assert.deepEqual(console, [[2, 'hi']]);
    assert.equal(fns._get_osfhandle.handler([fd]), 2);
    assert.equal(fns._close.handler([fd]), 0);
    assert.equal(fns._open_osfhandle.handler([2, 0]), fd, 'the number is free again');
});

test('_open_osfhandle takes a Unicode translation, as _setmode does', ()=>{
    const { memory, handles, errno, fns, text } = withHandles({
        'C:\\game\\u.txt': new Uint8Array(0),
    });
    const fd = fns._open_osfhandle.handler([handles.create('C:\\game\\u.txt'), O_U16TEXT]);
    assert.ok(fd > 2);
    assert.equal(fns._write.handler([fd, memory.put('a\0\n\0'), 4]), 4);
    assert.equal(text('C:\\game\\u.txt'), 'a\0\r\0\n\0', 'the handle\'s file is as it was: no BOM');
    assert.equal(fns._setmode.handler([fd, O_TEXT]), O_WTEXT);
    assert.deepEqual(errno, []);
});

test('without a handle table the two are not exported', ()=>{
    const { fns } = build();
    assert.equal(fns._get_osfhandle, undefined);
    assert.equal(fns._open_osfhandle, undefined);
    const { fns: joined } = withHandles();
    assert.deepEqual([argBytesOf(joined._get_osfhandle), argBytesOf(joined._open_osfhandle)], [4,
        8]);
});

test('every entry is cdecl with the argument count it reads', ()=>{
    const { fns } = build();
    const expected = {
        _open: 12, _close: 4, _read: 12, _write: 12, _lseek: 12, _fstat: 8, _stat: 8,
        _setmode: 8, _tell: 4, _eof: 4, _filelength: 4,
    };
    for (const [name, argBytes] of Object.entries(expected))
    {
        assert.deepEqual([fns[name].convention, argBytesOf(fns[name])], ['cdecl', argBytes], name);
    }
});

test('_dup shares a file and its position; _dup2 puts one on a standard number and back', ()=>{
    // Wine's msvcrt test_std_stream_buffering: stdout sent to a file through
    // a copy of the console's descriptor, and given back to it the same way.
    const { memory, files, errno, fns, open, text, console } = withHandles();
    const fd = open('C:\\game\\dup.txt', O_CREAT | O_RDWR | O_BINARY);
    const copy = fns._dup.handler([fd]);
    assert.ok(copy > fd);
    assert.equal(fns._write.handler([fd, memory.put('ab'), 2]), 2);
    assert.equal(fns._tell.handler([copy]), 2, 'one position');
    assert.equal(fns._write.handler([copy, memory.put('c'), 1]), 1);
    assert.equal(text('C:\\game\\dup.txt'), 'abc');

    const console1 = fns._dup.handler([1]);
    assert.equal(fns._dup2.handler([fd, 1]), 0);
    assert.equal(fns._write.handler([1, memory.put('d'), 1]), 1);
    assert.equal(text('C:\\game\\dup.txt'), 'abcd', 'stdout writes to the file');
    assert.equal(fns._dup2.handler([console1, 1]), 0);
    assert.equal(fns._write.handler([1, memory.put('e'), 1]), 1);
    assert.deepEqual(console.map(([, written])=>written), ['e'], 'and to the console again');

    assert.equal(fns._close.handler([fd]), 0);
    assert.equal(fns._close.handler([copy]), 0);
    assert.equal(fns._close.handler([console1]), 0);
    assert.deepEqual(files.closed, ['C:\\game\\dup.txt'], 'closed once, by the last holder');
    assert.equal(fns._dup2.handler([0, -1]), -1, 'a target out of reach');
    assert.equal(fns._dup.handler([77]), -1, 'a number not open');
    assert.deepEqual(errno, [EBADF, EBADF]);
});

test('__pioinfo holds each descriptor of its first block as a program reads it in place', ()=>{
    // Wine's msvcrt test__open_osfhandle and test_ioinfo_flags read the
    // table directly: the handle and wxflag of a descriptor open, the
    // handle INVALID_HANDLE_VALUE and no flags once it is closed.
    const WX_OPEN = 0x01;
    const WX_TTY = 0x40;
    const WX_TEXT = 0x80;
    const memory = fakeMemory();
    const files = fakeVolume({ 'C:\\game\\info.tst': new Uint8Array(0) },
        { directories: ['C:\\', 'C:\\game'] });
    const handles = fakeHandles(files);
    const TABLE = 0x80000;
    let placed = 0;
    const descriptors = createDescriptors({
        files, handles, errno: ()=>{}, guest: memory.guest,
        ioinfo: ()=>(placed === 0 ? [] : [{ at: placed, layout: IOINFO_LAYOUTS.msvcrt.at(4) }]),
    });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ ...memory, files },
        descriptors));
    assert.deepEqual(fns.__pioinfo.pointers, [{ at: 0, to: '__pioinfo', offset: 256 }],
        'the first pointer is to the block after the 64 of them');
    memory.writeMemory(TABLE, fns.__pioinfo.data());
    placed = TABLE;
    const view = new DataView(memory.bytes.buffer);
    /** @param {number} fd */
    const entry = fd=>({ handle: view.getInt32(TABLE + 256 + fd * 36, true),
        wxflag: memory.bytes[TABLE + 256 + fd * 36 + 4] });

    assert.deepEqual(entry(1), { handle: 2, wxflag: WX_OPEN | WX_TTY | WX_TEXT }, 'stdout');
    assert.deepEqual(entry(7), { handle: INVALID_HANDLE_VALUE, wxflag: 0 }, 'not open');

    const handle = handles.create('C:\\game\\info.tst');
    const adopted = fns._open_osfhandle.handler([handle, 0]);
    assert.deepEqual(entry(adopted), { handle, wxflag: WX_OPEN }, 'binary, on its handle');
    assert.equal(fns._close.handler([adopted]), 0);
    assert.deepEqual(entry(adopted), { handle: INVALID_HANDLE_VALUE, wxflag: 0 });

    const opened = fns._open.handler([memory.put('C:\\game\\info.tst'), O_RDWR | O_TEXT, 0]);
    assert.deepEqual(entry(opened), { handle: INVALID_HANDLE_VALUE, wxflag: WX_OPEN | WX_TEXT },
        'no handle until one is asked for');
    const asked = fns._get_osfhandle.handler([opened]);
    assert.deepEqual(entry(opened), { handle: asked, wxflag: WX_OPEN | WX_TEXT });

    // exflag: the Unicode translation and the lock made, kept past the close.
    /** @param {number} fd */
    const exflag = fd=>view.getInt32(TABLE + 256 + fd * 36 + 8, true);
    const unicode = fns._open.handler([memory.put('C:\\game\\info.tst'),
        O_CREAT | O_TRUNC | O_WRONLY | O_WTEXT, 0]);
    assert.equal(exflag(unicode), 0x02 | 0x04 | 0x08, 'EF_UTF16 | EF_CRIT_INIT | EF_UNK_UNICODE');
    assert.equal(fns._close.handler([unicode]), 0);
    assert.equal(exflag(unicode), 0x0e);
    assert.equal(entry(unicode).wxflag, 0);
    assert.equal(exflag(unicode + 4), 0, 'a number never opened');
    const utf8 = fns._open.handler([memory.put('C:\\game\\info.tst'), O_RDONLY | O_U8TEXT, 0]);
    assert.equal(exflag(utf8), 0x01 | 0x04);
});

test('MSVCR80\'s __pioinfo is 64-byte entries: the lock made, then textmode and unicode', ()=>{
    // Wine's msvcr80 test_ioinfo_flags: the word at 8 is 1 once a number
    // was opened, and the byte at 36 holds `textmode` (0 ANSI, 1 UTF-8,
    // 2 UTF-16) under `unicode`, set by _O_WTEXT; both kept past the close.
    const WX_OPEN = 0x01;
    const WX_TEXT = 0x80;
    const memory = fakeMemory();
    const files = fakeVolume({ 'C:\\game\\info.tst': new Uint8Array(0) },
        { directories: ['C:\\', 'C:\\game'] });
    const handles = fakeHandles(files);
    const [OLD, NEW] = [0x80000, 0x90000];
    const tables = [{ at: OLD, layout: IOINFO_LAYOUTS.msvcrt.at(4) },
        { at: NEW, layout: IOINFO_LAYOUTS.msvcr80.at(4) }];
    const descriptors = createDescriptors({
        files, handles, errno: ()=>{}, guest: memory.guest, ioinfo: ()=>tables,
    });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ ...memory, files },
        descriptors));
    const later = ioinfoExport(descriptors, IOINFO_LAYOUTS.msvcr80.at(4));
    assert.equal(later.data().length, 256 + 32 * 64);
    memory.writeMemory(OLD, fns.__pioinfo.data());
    memory.writeMemory(NEW, later.data());
    const view = new DataView(memory.bytes.buffer);
    /** @param {number} fd */
    const entry = fd=>{
        const at = NEW + 256 + fd * 64;
        return { handle: view.getInt32(at, true), wxflag: memory.bytes[at + 4],
            lock: view.getInt32(at + 8, true), mode: memory.bytes[at + 36] };
    };
    const open = (/** @type {number} */ flags)=>fns._open.handler(
        [memory.put('C:\\game\\info.tst'), O_CREAT | O_TRUNC | O_WRONLY | flags, 0]);

    const wtext = open(O_WTEXT);
    const handle = fns._get_osfhandle.handler([wtext]);
    assert.deepEqual(entry(wtext), { handle, wxflag: WX_OPEN | WX_TEXT, lock: 1, mode: 0x80 | 2 });
    assert.equal(view.getInt32(OLD + 256 + wtext * 36, true), handle, 'msvcrt\'s table too');
    assert.equal(fns._close.handler([wtext]), 0);
    assert.deepEqual(entry(wtext),
        { handle: INVALID_HANDLE_VALUE, wxflag: 0, lock: 1, mode: 0x82 });
    assert.deepEqual(entry(wtext + 4),
        { handle: INVALID_HANDLE_VALUE, wxflag: 0, lock: 0, mode: 0 });
    const text = open(O_TEXT);
    assert.deepEqual([entry(text).wxflag, entry(text).lock, entry(text).mode],
        [WX_OPEN | WX_TEXT, 1, 0]);
    assert.equal(fns._close.handler([text]), 0);
    const utf8 = open(O_U8TEXT);
    assert.deepEqual([entry(utf8).lock, entry(utf8).mode], [1, 1]);
});

test('at 64 bits past 4 GiB: __pioinfo[i][j].osfhnd is the handle, the table laid out at 8',
    ()=>{
        // x64's ioinfo: an intptr_t handle, wxflag at 8, exflag at 12, a
        // 40-byte critical section from 16: 56 bytes, MSVCR80's 88 with
        // textmode at 56; __pioinfo's 64 block pointers eight bytes each.
        const base = 0x100000000;
        const bytes = new Uint8Array(0x4000);
        const guest = guestWindow(bytes, { base, pointerSize: 8 });
        const files = fakeVolume({ 'C:\\game\\info.tst': new Uint8Array(0) },
            { directories: ['C:\\', 'C:\\game'] });
        const handles = fakeHandles(files);
        const [OLD, NEW] = [base, base + 0x1000];
        const old = IOINFO_LAYOUTS.msvcrt.at(8);
        const later = IOINFO_LAYOUTS.msvcr80.at(8);
        assert.deepEqual([old.SIZE, old.osfhnd, old.wxflag, old.exflag, old.crit],
            [56, 0, 8, 12, 16]);
        assert.deepEqual([later.SIZE, later.textmode], [88, 56]);
        const descriptors = createDescriptors({ files, handles, errno: ()=>{}, guest,
            ioinfo: ()=>[{ at: OLD, layout: old }, { at: NEW, layout: later }] });
        const fns = /** @type {Record<string, any>} */ (createIoFunctions({ guest,
            files }, descriptors));
        // Placed as the loader places them, the first block pointer whole.
        for (const [at, made] of [[OLD, fns.__pioinfo], [NEW, ioinfoExport(descriptors, later)]])
        {
            assert.deepEqual(made.pointers, [{ at: 0, to: '__pioinfo', offset: 512 }]);
            guest.setBytes(at, made.data());
            guest.setPtr(at, at + made.pointers[0].offset);
        }
        /** __pioinfo[fd >> 5][fd & 31] of a table. @param {number} table @param {number} fd */
        const osfhnd = (table, fd)=>{
            const layout = table === OLD ? old : later;
            const entry = guest.ptr(table + (fd >> 5) * 8) + (fd & 31) * layout.SIZE;
            return { handle: guest.u32(entry) + guest.u32(entry + 4) * 2 ** 32,
                wxflag: guest.u8(entry + layout.wxflag) };
        };
        assert.deepEqual(osfhnd(OLD, 1), { handle: 2, wxflag: 0x01 | 0x40 | 0x80 }, 'stdout');
        assert.equal(osfhnd(NEW, 7).handle, 2 ** 64 - 1, 'not open: INVALID_HANDLE_VALUE whole');
        guest.writeAnsi(base + 0x3000, 'C:\\game\\info.tst');
        const opened = fns._open.handler([base + 0x3000,
            O_CREAT | O_TRUNC | O_WRONLY | O_WTEXT, 0]);
        const handle = fns._get_osfhandle.handler([opened]);
        for (const table of [OLD, NEW])
        {
            assert.deepEqual(osfhnd(table, opened), { handle, wxflag: 0x01 | 0x80 });
        }
        assert.equal(guest.u8(NEW + 512 + opened * 88 + 56), 0x82, 'textmode past the lock');
        assert.equal(guest.u32(OLD + 512 + opened * 56 + 12), 0x0e, 'exflag at 12');
    });

test('_wopen, _sopen and _wsopen open as _open does, the share flag ignored', ()=>{
    const { memory, fns, files, errno } = build({ 'C:\\game\\caf\u00e9.bin': bytesOf('xyz') });
    const opened = fns._wopen.handler([memory.putWide('C:\\game\\caf\u00e9.bin'), O_RDONLY, 0]);
    assert.equal(opened, 3);
    assert.equal(fns._sopen.handler([memory.put('C:\\game\\new.bin'), O_CREAT | O_WRONLY, 0x40,
        0x180]), 4);
    assert.equal(fns._wsopen.handler([memory.putWide('C:\\game\\new2.bin'), O_CREAT | O_WRONLY,
        0x40, 0x180]), 5);
    assert.ok('C:\\game\\new.bin' in files.files && 'C:\\game\\new2.bin' in files.files);
    assert.deepEqual([argBytesOf(fns._wopen), argBytesOf(fns._sopen), argBytesOf(fns._wsopen)],
        [12, 16, 16]);
    assert.equal(fns._wopen.handler([memory.putWide('C:\\game\\none.bin'), O_RDONLY, 0]), -1);
    assert.deepEqual(errno, [ENOENT]);
});

test('_chsize cuts a file, grows it with zeroes and keeps the position', ()=>{
    const { fns, files, errno, open, tell } = build({ 'C:\\game\\f.bin': bytesOf('abcdef') });
    const fd = open('C:\\game\\f.bin', O_RDWR);
    fns._lseek.handler([fd, 2, SEEK_SET]);
    assert.equal(fns._chsize.handler([fd, 3]), 0);
    assert.deepEqual([...files.files['C:\\game\\f.bin']], [...bytesOf('abc')].map(Number));
    assert.equal(fns._chsize.handler([fd, 5]), 0);
    assert.deepEqual([...files.files['C:\\game\\f.bin']], [0x61, 0x62, 0x63, 0, 0]);
    assert.equal(tell(fd), 2, 'the position stays');

    const readOnly = open('C:\\game\\f.bin', O_RDONLY);
    assert.equal(fns._chsize.handler([readOnly, 1]), -1);
    assert.equal(fns._chsize.handler([77, 1]), -1);
    assert.equal(fns._chsize.handler([fd, -1]), -1);
    assert.deepEqual(errno, [EBADF, EBADF, EINVAL]);

});

test('_isatty: the console\'s descriptors are character devices, a file is not', ()=>{
    const { fns, open, errno } = build({ 'C:\\game\\save.dat': bytesOf('x') });
    for (const fd of [0, 1, 2])
    {
        assert.equal(fns._isatty.handler([fd]), 0x40, `descriptor ${fd}`);
    }
    const fd = open('C:\\game\\save.dat', 0);
    assert.ok(fd > 2);
    assert.equal(fns._isatty.handler([fd]), 0);
    assert.deepEqual(errno, []);
    assert.equal(fns._isatty.handler([77]), 0, 'a number not open');
    assert.deepEqual(errno, [9], 'EBADF');
    assert.equal(fns._isatty.convention, 'cdecl');
});

test('_creat makes or truncates a file for reading and writing, in _fmode\'s translation', ()=>{
    // Wine's msvcrt test__creat: four bytes written, read back after a seek;
    // in text mode the two LFs take a CR each.
    const data = bytesOf('a\nb\n');
    for (const [fmode, length] of [[O_TEXT, 6], [O_BINARY, 4]])
    {
        const { memory, fns } = build({ 'C:\\game\\old.tst': bytesOf('old contents') },
            { fmode });
        const fd = fns._creat.handler([memory.put('C:\\game\\old.tst'), 0]);
        assert.ok(fd > 2);
        const buffer = memory.allocate(8);
        memory.writeMemory(buffer, data);
        assert.equal(fns._write.handler([fd, buffer, 4]), 4);
        assert.equal(fns._tell.handler([fd]), length);
        assert.equal(fns._lseek.handler([fd, 0, SEEK_SET]), 0);
        assert.equal(fns._read.handler([fd, buffer, 6]), 4, 'the old contents are gone');
        assert.deepEqual([...memory.bytes.subarray(buffer, buffer + 4)], [...data]);
    }
    const { memory, fns } = build();
    assert.ok(fns._wcreat.handler([memory.putWide('C:\\game\\new.tst'), 0]) > 2);
});

test('a read or write the descriptor is not open for leaves ERROR_ACCESS_DENIED in _doserrno', ()=>{
    // Wine's msvcrt test_fileops: read on a write-only descriptor, write on a read-only one.
    const memory = fakeMemory();
    const files = fakeVolume({ 'C:\\game\\data.bin': bytesOf('abc') });
    /** @type {number[]} */
    const reasons = [];
    const descriptors = createDescriptors({ files, errno: ()=>{} });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({
        ...memory, files, errno: ()=>{}, doserrno: code=>reasons.push(code),
    }, descriptors));
    const path = memory.put('C:\\game\\data.bin');
    const writeOnly = fns._open.handler([path, O_WRONLY, 0]);
    const readOnly = fns._open.handler([path, O_RDONLY, 0]);
    const scratch = memory.allocate(4);
    assert.equal(fns._read.handler([writeOnly, scratch, 1]), -1);
    assert.equal(fns._write.handler([readOnly, scratch, 1]), -1);
    assert.equal(fns._read.handler([77, scratch, 1]), -1);
    assert.deepEqual(reasons, [5, 5], 'a number not open leaves it alone');
});

test('_O_SEQUENTIAL and fopen\'s S give the handle the sequential hint; R before S does not',
    async()=>{
        // Wine's msvcrt test_open_hints and test_fopen_hints: the handle's
        // FileModeInformation says FILE_SEQUENTIAL_ONLY.
        const { createStdioFunctions } = await import('./stdio.js');
        const O_RANDOM = 0x0010;
        const O_SEQUENTIAL = 0x0020;
        const { memory, handles, fns, open, files } = withHandles({
            'C:\\game\\hint.tst': new Uint8Array(0),
        });
        /** @param {number} fd */
        const hinted = fd=>Boolean(handles.file(fns._get_osfhandle.handler([fd]))?.sequential);
        for (const [flags, expected] of /** @type {[number, boolean][]} */ ([
            [O_BINARY, false], [O_BINARY | O_SEQUENTIAL, true], [O_BINARY | O_RANDOM, false],
            [O_BINARY | O_RANDOM | O_SEQUENTIAL, true]]))
        {
            const fd = open('C:\\game\\hint.tst', flags);
            assert.equal(hinted(fd), expected, `_open ${flags.toString(16)}`);
            fns._close.handler([fd]);
        }
        const descriptors = createDescriptors({ files, handles, errno: ()=>0, write: ()=>0 });
        const io = /** @type {Record<string, any>} */ (createIoFunctions({ ...memory, files,
            errno: ()=>0 }, descriptors));
        const stdio = /** @type {Record<string, any>} */ (createStdioFunctions(/** @type {any} */ ({
            ...memory, files, errno: ()=>0, iob: ()=>memory.allocate(32 * 20), descriptors,
            free: ()=>true })));
        for (const [mode, expected] of /** @type {[string, boolean][]} */ ([['rb', false],
            ['rbS', true], ['rbR', false], ['rbSR', true], ['rbRS', false]]))
        {
            const stream = stdio.fopen.handler([memory.put('C:\\game\\hint.tst'),
                memory.put(mode)]);
            const fd = stdio._fileno.handler([stream]);
            assert.equal(Boolean(handles.file(io._get_osfhandle.handler([fd]))?.sequential),
                expected, mode);
            stdio.fclose.handler([stream]);
        }
    });

test('__badioinfo is the entry of no descriptor: an invalid handle, text mode, not open', ()=>{
    const { fns } = build();
    const bytes = fns.__badioinfo.data();
    const view = new DataView(bytes.buffer);
    assert.equal(view.getInt32(0, true), -1);
    assert.equal(bytes[4], 0x80, 'WX_TEXT, and not WX_OPEN');
    assert.equal(bytes.length, 36);
});

test('_utime64 and _utime32 set a file\'s modification time; null is now; no file is ENOENT', ()=>{
    const { memory, files, fns, errno, open } = build({ 'C:\\game\\a.txt': bytesOf('a') });
    /** @type {[string, number][]} */
    const stamps = [];
    /** @param {string} path @param {number} ms */
    const setModified = (path, ms)=>stamps.push([path, ms]);
    /** @type {any} */ (files).setModified = setModified;
    const times = memory.allocate(16);
    const view = new DataView(memory.bytes.buffer);
    view.setBigInt64(times, 100n, true);
    view.setBigInt64(times + 8, 1700000000n, true);
    assert.equal(fns._utime64.handler([memory.put('C:\\game\\a.txt'), times]), 0);
    assert.deepEqual(stamps.at(-1), ['C:\\game\\a.txt', 1700000000000], 'the second time');
    view.setInt32(times, 5, true);
    view.setInt32(times + 4, 1000000000, true);
    assert.equal(fns._utime32.handler([memory.put('C:\\game\\a.txt'), times]), 0);
    assert.equal(stamps.at(-1)?.[1], 1000000000000);
    assert.equal(fns._utime64.handler([memory.put('C:\\game\\missing.txt'), times]), -1);
    assert.equal(errno.at(-1), 2);
    const fd = open('C:\\game\\a.txt', 0);
    view.setBigInt64(times + 8, 1234n, true);
    assert.equal(fns._futime64.handler([fd, times]), 0);
    assert.equal(stamps.at(-1)?.[1], 1234000);
    assert.equal(fns._futime64.handler([99, times]), -1);
    assert.equal(errno.at(-1), 9, 'EBADF');
});

test('at 64 bits past 4 GiB: a wide path is read where it lies, and a block whose low dword is'
    + ' zero is a block', ()=>{
    const base = 2 ** 32;
    const bytes = new Uint8Array(0x1000);
    const guest = guestWindow(bytes, { base, pointerSize: 8 });
    const files = fakeVolume({ 'C:\\game\\data.bin': bytesOf('data') },
        { directories: ['C:\\', 'C:\\game'], modified: Date.UTC(2001, 0, 2) });
    /** @type {[string, number][]} */
    const stamps = [];
    /** @type {any} */ (files).setModified = (/** @type {string} */ path,
        /** @type {number} */ ms)=>void stamps.push([path, ms]);
    const descriptors = createDescriptors({ files, errno: ()=>{}, fmode: ()=>0,
        write: ()=>{} });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ guest, files,
        errno: ()=>{} }, descriptors));
    guest.writeWide(base + 0x100, 'C:\\game\\data.bin');
    // The stat at the block's very start, its path past it.
    assert.equal(fns._wstat64.handler([base + 0x100, base]), 0);
    assert.equal(Number(guest.i64(base + 24)), 4, 'its size, where _stat64 keeps it');
    const fd = fns._wopen.handler([base + 0x100, O_RDONLY | O_BINARY, 0]);
    assert.ok(fd >= 3, 'opened by its wide name');
    assert.equal(fns._read.handler([fd, base, 4]), 4);
    assert.equal(guest.cstr(base, 4), 'data', 'read into the block where it lies');
    guest.set64(base + 0x200, 100n);
    guest.set64(base + 0x208, 1700000000n);
    assert.equal(fns._wutime64.handler([base + 0x100, base + 0x200]), 0);
    assert.deepEqual(stamps.at(-1), ['C:\\game\\data.bin', 1700000000000]);
    assert.equal(fns._pipe.handler([base, 64, O_BINARY]), 0);
    assert.notEqual(guest.i32(base), guest.i32(base + 4), 'two descriptors, at the start');
});

test('in a 64-bit process _stat is _stat64i32, _stati64 _stat64 and _utime _utime64: time_t'
    + ' whole', ()=>{
    // A 64-bit msvcrt.dll's time_t is an __int64: _stat64i32 has its size a
    // long at 20 and its times at 24, 32 and 40; _stat64 its size whole at
    // 24 and its times at 32, 40 and 48; a _utimbuf two __time64_t.
    const base = 2 ** 32;
    const bytes = new Uint8Array(0x1000);
    const view = new DataView(bytes.buffer);
    const guest = guestWindow(bytes, { base, pointerSize: 8 });
    // A time past 2038, which only a 64-bit time_t holds.
    const modified = Date.UTC(2040, 0, 1);
    const seconds = BigInt(modified / 1000);
    const files = fakeVolume({ 'C:\\game\\data.bin': bytesOf('data') },
        { directories: ['C:\\', 'C:\\game'], modified });
    /** @type {[string, number][]} */
    const stamps = [];
    /** @type {any} */ (files).setModified = (/** @type {string} */ path,
        /** @type {number} */ ms)=>void stamps.push([path, ms]);
    const descriptors = createDescriptors({ files, errno: ()=>{}, fmode: ()=>0,
        write: ()=>{} });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ guest, files,
        errno: ()=>{} }, descriptors));
    guest.writeAnsi(base + 0x800, 'C:\\game\\data.bin');
    guest.writeWide(base + 0x900, 'C:\\game\\data.bin');
    const fd = fns._open.handler([base + 0x800, O_RDONLY | O_BINARY, 0]);
    /** @param {string} name @param {number[]} args @param {boolean} long */
    const stat = (name, args, long)=>{
        bytes.fill(0xcc, 0, 0x100);
        assert.equal(fns[name].handler([...args, base]), 0, name);
        assert.equal(long ? view.getBigInt64(24, true) : BigInt(view.getInt32(20, true)), 4n,
            `${name}: the size`);
        assert.deepEqual((long ? [32, 40, 48] : [24, 32, 40]).map(at=>view.getBigInt64(at, true)),
            [seconds, seconds, seconds], `${name}: the three times whole`);
        assert.equal(bytes[long ? 56 : 48], 0xcc, `${name}: nothing past the record`);
    };
    stat('_stat', [base + 0x800], false);
    stat('_wstat', [base + 0x900], false);
    stat('_fstat', [fd], false);
    stat('_stati64', [base + 0x800], true);
    stat('_wstati64', [base + 0x900], true);
    stat('_fstati64', [fd], true);
    guest.set64(base + 0x200, 100n);
    guest.set64(base + 0x208, 2208988800n);
    for (const [name, target] of [['_utime', base + 0x800], ['_wutime', base + 0x900],
        ['_futime', fd]])
    {
        stamps.length = 0;
        assert.equal(fns[name].handler([target, base + 0x200]), 0, name);
        assert.deepEqual(stamps, [['C:\\game\\data.bin', 2208988800000]],
            `${name}: the modification time, an __int64 after the access time's`);
    }
});

test('a stream reads ahead into a window in the program heap, let go at the close', ()=>{
    const memory = fakeMemory();
    const text = bytesOf(MYTEXT);
    const files = fakeVolume({ 'C:\\game\\a.txt': text },
        { directories: ['C:\\', 'C:\\game'] });
    /** @type {number[]} */
    const held = [];
    /** @type {number[]} */
    const freed = [];
    const descriptors = createDescriptors({ files, errno: ()=>{}, guest: memory.guest,
        heap: { allocate: bytes=>{
            const at = memory.allocate(bytes);
            held.push(at);
            return at;
        }, free: at=>freed.push(at) } });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ ...memory, files,
        errno: ()=>{} }, descriptors));
    const fd = fns._open.handler([memory.put('C:\\game\\a.txt'), O_RDONLY | O_BINARY, 0]);
    const descriptor = /** @type {any} */ (descriptors.get(fd));
    const reads = files.reads;
    const first = /** @type {Uint8Array} */ (descriptors.pull(descriptor, 64, true));
    const second = /** @type {Uint8Array} */ (descriptors.pull(descriptor, 64, true));
    assert.equal(files.reads - reads, 1, 'the second line from what the first read');
    assert.equal(held.length, 1, 'one window');
    assert.deepEqual(memory.bytes.subarray(held[0], held[0] + text.length), text);
    assert.equal(second.buffer, memory.bytes.buffer, 'answered where it lies in the heap');
    assert.equal(String.fromCharCode(...second), 'second line\n');
    assert.equal(first.length, 29);
    fns._close.handler([fd]);
    assert.deepEqual(freed, held);
});

test('_write borrows binary and plain text pieces, stopping on a short write', ()=>{
    const { memory, files, fns, open, tell } = build();
    const path = 'C:\\game\\pieces.txt';
    const fd = open(path, O_CREAT | O_WRONLY | O_APPEND | O_TEXT);
    const at = memory.put('abcdefgh');
    const before = memory.guest.foldBytes;
    memory.guest.foldBytes = (address, length, take, seed)=>{
        for (let done = 0; done < length; done += 3)
        {
            seed = before(address + done, Math.min(3, length - done),
                (sum, offset, part)=>take(sum, done + offset, part), seed);
        }
        return seed;
    };
    const write = files.write;
    let calls = 0;
    files.write = (node, position, bytes)=>{
        assert.equal(bytes.buffer, memory.bytes.buffer);
        calls++;
        return write(node, position, calls === 2 ? bytes.subarray(0, 1) : bytes);
    };
    assert.equal(fns._write.handler([fd, at, 8]), -1);
    assert.equal(tell(fd), 4);
    assert.equal(calls, 2, 'nothing written after the short second piece');
    assert.deepEqual([...files.files[path]], [...bytesOf('abcd')]);
    const other = open('C:\\game\\raw.bin', O_CREAT | O_WRONLY | O_BINARY);
    assert.equal(fns._write.handler([other, at, 8]), 8);
    assert.equal(tell(other), 8);
});

test('_write keeps a split surrogate pair and one CRLF through many bounded blocks', ()=>{
    const { memory, files, fns, open } = build();
    const path = 'C:\\game\\pieces8.txt';
    const fd = open(path, O_CREAT | O_WRONLY | O_U8TEXT);
    const at = memory.allocate(0x10000) + 1;
    const text = 'x'.repeat(4092) + '😀\ny\ud800' + 'a'.repeat(8300);
    memory.guest.writeWide(at, text);
    const before = memory.guest.foldBytes;
    let lent = false;
    memory.guest.foldBytes = (address, length, take, seed)=>{
        lent = true;
        for (let done = 0; done < length; done += 2729)
        {
            seed = before(address + done, Math.min(2729, length - done),
                (sum, offset, part)=>take(sum, done + offset, part), seed);
        }
        lent = false;
        return seed;
    };
    const write = files.write;
    const backing = new Set();
    files.write = (node, position, bytes)=>{
        assert.ok(bytes.length <= 4096);
        assert.equal(lent, false, 'no room can be made while the program\'s bytes are lent');
        backing.add(bytes.buffer);
        return write(node, position, bytes);
    };
    assert.equal(fns._write.handler([fd, at, text.length * 2]), text.length * 2);
    assert.equal(backing.size, 1);
    assert.deepEqual(files.files[path], new TextEncoder().encode('\ufeff'
        + text.replace('\n', '\r\n')));
});

test('text written while another write of text waits for its room goes out whole, and so does the'
    + ' other', ()=>{
    const { memory, files, fns, open } = build();
    const lines = (/** @type {string} */ mark)=>`${mark.repeat(9)}\n`.repeat(900);
    const outer = open('C:\\game\\outer.txt', O_CREAT | O_WRONLY | O_TEXT);
    const inner = open('C:\\game\\inner.txt', O_CREAT | O_WRONLY | O_TEXT);
    const [first, second] = ['a', 'b'].map(mark=>memory.put(lines(mark)));
    const write = files.write;
    // One converter is kept from a write before.
    assert.equal(fns._write.handler([inner, second, 10]), 10);
    let nested = 0;
    // The wait answers another executor's thread, whose call is a write of text too.
    files.write = (node, position, bytes)=>{
        if (bytes[0] === 97 && nested++ < 2)
        {
            assert.equal(fns._write.handler([inner, second, 9000]), 9000);
        }
        return write(node, position, bytes);
    };
    assert.equal(fns._write.handler([outer, first, 9000]), 9000);
    assert.ok(nested > 2);
    const asWritten = (/** @type {string} */ mark)=>[...bytesOf(
        lines(mark).replaceAll('\n', '\r\n'))];
    assert.deepEqual([...files.files['C:\\game\\outer.txt']], asWritten('a'));
    assert.deepEqual([...files.files['C:\\game\\inner.txt']],
        [...bytesOf('bbbbbbbbb\r\n'), ...asWritten('b'), ...asWritten('b')]);
});

test('a stream consumes its Cellar window directly and a pending fill cannot outlive close',
    async()=>{
        const memory = fakeMemory();
        const run = await trackedRun();
        const guest = memory.guest;
        guest.run = run;
        guest.view = ()=>assert.fail('reassembled the read-ahead window');
        const files = fakeVolume({ 'C:\\game\\a.txt': bytesOf(MYTEXT) },
            { directories: ['C:\\', 'C:\\game'] });
        const descriptors = createDescriptors({ files, errno: ()=>{}, guest,
            heap: { allocate: ()=>assert.fail('created another heap window'), free(){} } });
        const fns = /** @type {Record<string, any>} */ (createIoFunctions({ ...memory, files,
            errno: ()=>{} }, descriptors));
        const fd = fns._open.handler([memory.put('C:\\game\\a.txt'), O_RDONLY | O_BINARY, 0]);
        const descriptor = /** @type {any} */ (descriptors.get(fd));
        const first = await descriptors.pull(descriptor, 64, true);
        assert.ok(liesIn(first, run.memory));
        assert.equal(run.count(), 1);
        const second = await descriptors.pull(descriptor, 64, true);
        assert.equal(String.fromCharCode(...second), 'second line\n');
        descriptor.ahead = null;
        descriptor.position = 0;
        /** @type {any} */ (files).readInto = async(/** @type {any} */ node,
            /** @type {number} */ at, /** @type {number} */ length,
            /** @type {(part: Uint8Array, from: number) => void} */ put)=>
        {
            await Promise.resolve();
            put(Uint8Array.of(42), 0);
            return 1;
        };
        const pending = descriptors.pull(descriptor, 64, true);
        fns._close.handler([fd]);
        assert.equal(run.count(), 0);
        assert.equal((await pending).length, 0);
        assert.equal(descriptor.ahead, null);
        run.close();
    });

test('a full volume rejects a BOM, descriptor writes and growth with ENOSPC', ()=>{
    const { memory, files, fns, open, tell, errno } = build();
    const write = files.write;
    const full = ()=>{ throw Object.assign(new Error('no disk space'), { code: 'DISK_FULL' }); };
    files.write = full;
    files.truncate = full;
    const path = 'C:\\game\\full.bin';
    assert.equal(open(path, O_CREAT | O_WRONLY | O_U16TEXT), -1);
    const fd = open(path, O_CREAT | O_RDWR | O_BINARY);
    assert.equal(fd, 3, 'a failed BOM must give back the descriptor');
    const data = memory.put('x\n');
    assert.equal(fns._write.handler([fd, data, 2]), -1);
    assert.equal(fns._chsize.handler([fd, 10]), -1);
    assert.equal(tell(fd), 0);
    const text = open(path, O_WRONLY | O_TEXT);
    assert.equal(fns._write.handler([text, data, 2]), -1);
    assert.deepEqual(errno, [28, 28, 28, 28]);
    files.write = write;
    assert.equal(fns._write.handler([text, data, 2]), 2);
    assert.equal(tell(text), 3);
    assert.equal(fns._write.handler([fd, data, 2]), 2);
    assert.equal(tell(fd), 2);
});

/** The most a text read asks the volume for at once, and the bytes past it a fold looks at. */
const TEXT_PIECE = 0x10000 + 8;

/**
 * Descriptors and streams over one file, the longest range any read asked
 * the volume to answer with an array kept in `asked`.
 *
 * @param {Uint8Array} bytes @param {4 | 8} width @param {boolean} [late]
 */
function largeFile(bytes, width, late = false){
    const size = 0x10000 + bytes.length * 2;
    const flat = new Uint8Array(size);
    const guest = heapGuest(flat, width);
    const files = fakeVolume({ 'C:\\game\\big.txt': bytes },
        { late, directories: ['C:\\', 'C:\\game'] });
    const asked = { largest: 0 };
    const read = files.read;
    files.read = (node, at, length)=>{
        asked.largest = Math.max(asked.largest, length);
        return read(node, at, length);
    };
    const heap = { allocate: ()=>0, free(){} };
    const descriptors = createDescriptors({ files, errno: ()=>{}, guest, heap });
    const fns = /** @type {Record<string, any>} */ (createIoFunctions({ guest, files,
        errno: ()=>{} }, descriptors));
    flat.set(bytesOf('C:\\game\\big.txt\0'), 0x100);
    /** @param {number} flags */
    const open = flags=>fns._open.handler([0x100, flags, 0]);
    return { flat, fns, descriptors, asked, open, BUFFER: 0x1000 };
}

for (const width of /** @type {const} */ ([4, 8]))
{
    for (const late of [false, true])
    {
        const name = `${width * 8}-bit${late ? ', its bytes on their way' : ''}`;

        test(`a text _read of a whole file holds a piece of it at a time, ${name}`, async()=>{
            // Every seventh line's CR LF moves against the pieces, and lone
            // CRs end some of them; 1 MiB and a piece's half past it.
            const line = 'abcdefg\r\nhi\rj\r\r\nk\n';
            const bytes = bytesOf(line.repeat(Math.ceil((1 << 20) / line.length) + 1900));
            const text = line.replaceAll('\r\n', '\n');
            const expected = bytesOf(text.repeat(bytes.length / line.length));
            const { flat, fns, asked, open, BUFFER } = largeFile(bytes, width, late);
            const fd = await open(O_RDONLY | O_TEXT);
            const count = await fns._read.handler([fd, BUFFER, bytes.length]);
            assert.equal(count, expected.length);
            assert.ok(Buffer.from(flat.buffer, BUFFER, count).equals(expected));
            assert.equal(fns._tell.handler([fd]), bytes.length);
            assert.ok(asked.largest <= TEXT_PIECE, `${asked.largest} bytes held at once`);
        });

        test(`a Unicode _read of a whole file holds a piece of it at a time, ${name}`, async()=>{
            const line = 'añ😀\r\nb\r';
            const text = line.repeat(60000);
            const bytes = new TextEncoder().encode(`\ufeff${text}`);
            const expected = Buffer.from(text.replaceAll('\r\n', '\n'), 'utf16le');
            const { flat, fns, asked, open, BUFFER } = largeFile(bytes, width, late);
            const fd = await open(O_RDONLY | O_U8TEXT);
            const count = await fns._read.handler([fd, BUFFER, expected.length]);
            assert.equal(count, expected.length);
            assert.ok(Buffer.from(flat.buffer, BUFFER, count).equals(expected));
            assert.ok(asked.largest <= 2 * TEXT_PIECE, `${asked.largest} bytes held at once`);
        });
    }
}

test('a text _read in pieces answers what one fold of the same bytes does', ()=>{
    // The reference is the one-piece path: the same bytes read by counts below
    // a piece, at every way a CR, an LF or a ^Z can fall around its end.
    const edge = 0x10000;
    for (const tail of ['\r\n', '\r', '\r\r\n', 'x\r', '\r\nx', '\x1axy', '\r\x1a', 'xy'])
    {
        for (let shift = -3; shift <= 1; shift++)
        {
            for (let cut = -1; cut <= tail.length; cut++)
            {
                const bytes = bytesOf('a'.repeat(edge + shift) + tail);
                const count = edge + shift + cut;
                const long = largeFile(bytes, 4);
                const fd = long.open(O_RDONLY | O_TEXT);
                const got = long.fns._read.handler([fd, long.BUFFER, count]);
                const skip = 0x100;
                const short = largeFile(bytes.subarray(skip), 4);
                const other = short.open(O_RDONLY | O_TEXT);
                const want = short.fns._read.handler([other, short.BUFFER, count - skip]);
                const what = JSON.stringify([tail, shift, cut]);
                assert.equal(got, want + skip, what);
                assert.deepEqual(long.flat.subarray(long.BUFFER + skip, long.BUFFER + got),
                    short.flat.subarray(short.BUFFER, short.BUFFER + want), what);
                assert.equal(long.fns._tell.handler([fd]),
                    short.fns._tell.handler([other]) + skip, what);
                assert.equal(long.fns._read.handler([fd, long.BUFFER, 1]),
                    short.fns._read.handler([other, short.BUFFER, 1]), what);
            }
        }
    }
});

test('a line read by a call with a large limit holds a piece of the line, not the limit', ()=>{
    const { descriptors, open, asked } = largeFile(bytesOf(`${'x'.repeat(9000)}\r\nnext\r\n`), 4);
    const descriptor = /** @type {any} */ (descriptors.get(open(O_RDONLY | O_TEXT)));
    const line = ()=>{
        let text = '';
        const count = descriptors.pullInto(descriptor, 1 << 24, (bytes, at)=>{
            assert.equal(at, text.length);
            assert.ok(bytes.buffer.byteLength <= 4096, `${bytes.buffer.byteLength} held`);
            text += String.fromCharCode(...bytes);
        }, { line: true });
        assert.equal(count, text.length);
        return text;
    };
    assert.equal(line(), `${'x'.repeat(9000)}\n`);
    assert.equal(line(), 'next\n');
    assert.ok(asked.largest <= 4097, `${asked.largest} bytes asked for a line`);
});

/**
 * What one read of `count` bytes in text mode answers, as it was made whole:
 * the range folded at once. The reference the pieces are held to.
 *
 * @param {Uint8Array} file @param {number} position @param {number} count
 */
function foldedWhole(file, position, count){
    const raw = file.subarray(position, position + count);
    /** @type {number[]} */
    const out = [];
    for (let at = 0; at < raw.length; at++)
    {
        if (raw[at] === 0x1a)
        {
            return { out, position: position + raw.length, ended: true };
        }
        if (raw[at] === 0x0d && at + 1 === raw.length)
        {
            const next = file[position + raw.length];
            const alone = out.length === 0;
            if (next !== 0x0a || alone)
            {
                out.push(next === 0x0a ? 0x0a : 0x0d);
            }
            return { out, position: position + raw.length + (next === 0x0a && alone ? 1 : 0),
                ended: false };
        }
        if (raw[at] !== 0x0d || raw[at + 1] !== 0x0a)
        {
            out.push(raw[at]);
        }
    }
    return { out, position: position + raw.length, ended: false };
}

/** Numbers below a bound, the same ones for the same seed. @param {number} seed */
function randomFrom(seed){
    /** @param {number} below */
    return below=>{
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return (seed >>> 0) % below;
    };
}

test('random text files read by random counts answer as the range folded whole does', async()=>{
    const random = randomFrom(0x2545f491);
    const PIECE = 0x10000;
    let ends = 0;
    let marks = 0;
    for (let run = 0; run < 60; run++)
    {
        const file = new Uint8Array(PIECE + random(2 * PIECE));
        const dense = 2 + random(20);
        for (let at = 0; at < file.length; at++)
        {
            file[at] = random(dense) === 0 ? [0x0d, 0x0a, 0x0d][random(3)] : 0x61 + random(26);
        }
        const start = random(4);
        file.set([[0x0d, 0x0a], [0x0d, 0x61], [0x0d, 0x0d]][random(3)], start + PIECE - 1);
        if (random(3) === 0)
        {
            file[random(file.length)] = 0x1a;
            marks++;
        }
        const late = random(4) === 0;
        const { flat, fns, open, BUFFER } = largeFile(file, random(2) ? 8 : 4, late);
        const fd = await open(O_RDONLY | O_TEXT);
        let expected = { out: /** @type {number[]} */ ([]), position: start, ended: false };
        fns._lseek.handler([fd, start, SEEK_SET]);
        for (let step = 0; step < 6 && !expected.ended; step++)
        {
            const count = step === 0 ? PIECE + random(3) * random(PIECE)
                : 1 + random([3, 5000, 2 * PIECE][random(3)]);
            expected = foldedWhole(file, expected.position, count);
            const what = `run ${run} step ${step} count ${count}`;
            assert.equal(await fns._read.handler([fd, BUFFER, count]), expected.out.length, what);
            assert.ok(Buffer.from(flat.buffer, BUFFER, expected.out.length)
                .equals(Uint8Array.from(expected.out)), what);
            assert.equal(fns._tell.handler([fd]), expected.position, what);
        }
        if (expected.ended)
        {
            ends++;
            assert.equal(await fns._read.handler([fd, BUFFER, 9]), 0, 'nothing past the ^Z');
        }
    }
    assert.ok(marks > 5 && ends > 5, `${marks} files with a ^Z, ${ends} read to it`);
});

/**
 * What a read of `limit` bytes of UTF-16 answers from a file's units, each
 * with where it ends in the file: CR LF as LF, none past `end`.
 *
 * @param {{ units: number[], ends: number[] }} file @param {number} position
 * @param {number} limit @param {number} end
 */
function unitsWhole({ units, ends }, position, limit, end){
    let at = position === 0 ? 0 : ends.lastIndexOf(position) + 1;
    /** @type {number[]} */
    const out = [];
    while (at < units.length && ends[at] <= end && out.length < limit >> 1)
    {
        const folds = units[at] === 0x0d && units[at + 1] === 0x0a && ends[at + 1] <= end;
        // A pair of surrogates ends together, and goes together or not at all.
        const pair = !folds && ends[at] === ends[at + 1];
        if (pair && out.length + 2 > limit >> 1)
        {
            break;
        }
        out.push(...folds ? [0x0a] : units.slice(at, at + (pair ? 2 : 1)));
        at += folds || pair ? 2 : 1;
    }
    return { out, position: at === 0 ? 0 : ends[at - 1] };
}

test('random UTF-16 and UTF-8 files read by random counts answer as the range whole', async()=>{
    const random = randomFrom(0x1b873593);
    for (let run = 0; run < 40; run++)
    {
        const utf16 = random(2) === 0;
        const dense = 2 + random(12);
        /** @type {string[]} */
        const parts = [];
        for (let at = 40000 + random(60000); at > 0; at--)
        {
            parts.push(random(dense) !== 0 ? String.fromCharCode(0x61 + random(26))
                : ['\r\n', '\r\n', '\r', '\n', '\u00e9', '\u20ac', '\u{1f600}'][random(7)]);
        }
        /** The units and where each ends, the mark's included. */
        const file = { units: /** @type {number[]} */ ([]), ends: /** @type {number[]} */ ([]) };
        let length = 0;
        for (const character of `\ufeff${parts.join('')}`)
        {
            const size = utf16 ? 2 * character.length : Buffer.byteLength(character);
            length += size;
            [...Array(character.length).keys()].forEach(index=>{
                file.units.push(character.charCodeAt(index));
                file.ends.push(utf16 ? length - 2 * (character.length - 1 - index) : length);
            });
        }
        const bytes = new Uint8Array(Buffer.from(`\ufeff${parts.join('')}`,
            utf16 ? 'utf16le' : 'utf8'));
        const { flat, fns, descriptors, open, BUFFER } = largeFile(bytes, random(2) ? 8 : 4,
            random(4) === 0);
        const fd = await open(O_RDONLY | (utf16 ? O_U16TEXT : O_U8TEXT));
        const descriptor = /** @type {any} */ (descriptors.get(fd));
        let position = utf16 ? 2 : 3;
        for (let step = 0; step < 4; step++)
        {
            const limit = 2 * (1 + random([4, 3000, 60000, 60000][random(4)]));
            // _read takes what one read of its count spans; fread goes on to the count.
            const once = random(2) === 0;
            const span = (limit / 2 + 2) * (utf16 ? 2 : 3) + 2;
            const expected = unitsWhole(file, position, limit, once ? position + span : Infinity);
            const what = `run ${run} step ${step}: ${utf16 ? 16 : 8} ${limit} ${once}`;
            const count = await (once ? fns._read.handler([fd, BUFFER, limit])
                : descriptors.pullInto(descriptor, limit,
                    (piece, at)=>flat.set(piece, BUFFER + at)));
            assert.equal(count, expected.out.length * 2, what);
            assert.ok(Buffer.from(flat.buffer, BUFFER, count)
                .equals(Buffer.from(Uint16Array.from(expected.out).buffer)), what);
            position = expected.position;
            assert.equal(descriptor.position, position, what);
        }
    }
});
