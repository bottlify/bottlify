/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A database written through msi.dll as a program writes one: created,
 * filled with SQL, its summary set, committed -- and opened again from the
 * file with everything there.
 */

import { writeFile } from './steps.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { createMsiFunctions } from './functions.js';
import { decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { createHive } from '../advapi32/registry.js';
import { filesystemModule } from '../../filesystem/module.js';
import { createVolume } from '../kernel32/vfs.js';
import { openPaths } from './install.fixture.js';
import { logHost } from '../../log/testing.fixture.js';
import { guestOver, heapOver } from '../common/guest.fixture.js';

const MSIDBOPEN_READONLY = 0;
const MSIDBOPEN_CREATE = 3;
const PID_TITLE = 2;
const VT_LPSTR = 30;

/**
 * msi.dll over a flat memory and a fresh volume, its heap above 512 KiB.
 *
 * @param {number} [size]  the memory's bytes
 */
async function setup(size = 0x100000){
    const memory = new Uint8Array(size);
    const heap = heapOver(0x80000, size);
    const files = /** @type {any} */ (createVolume(await filesystemModule.create({ pageFile: await testPageFile() }, await logHost()), null));
    files.mkdir('C:\\work');
    const fns = /** @type {any} */ (createMsiFunctions(/** @type {any} */ ({
        guest: guestOver(memory),
        allocate: (/** @type {number} */ bytes)=>heap.allocate(bytes),
        free: (/** @type {number} */ at)=>heap.free(at),
        hive: createHive(),
        files,
        fullPath: (/** @type {string} */ path)=>path,
        callerThread: ()=>null,
    })));
    const view = new DataView(memory.buffer);
    // Above 64 KB, where a pointer is told from MsiOpenDatabase's modes.
    let scratch = 0x20000;
    /** @param {string} text */
    const put = text=>{
        const at = scratch;
        memory.set(encodeAnsi(`${text}\0`), at);
        scratch += text.length + 16;
        return at;
    };
    /** @param {string} name @param {number[]} args */
    const call = async(name, args)=>fns[name].handler(args);
    /** @param {string} sql @param {number} database */
    const run = async(sql, database)=>{
        assert.equal(await call('MsiDatabaseOpenViewA', [database, put(sql), 0x40]), 0, sql);
        const handle = view.getUint32(0x40, true);
        assert.equal(await call('MsiViewExecute', [handle, 0]), 0, sql);
        return handle;
    };
    /** @param {number} handle @param {number} field */
    const fieldText = async(handle, field)=>{
        view.setUint32(0x48, 256, true);
        await call('MsiRecordGetStringA', [handle, field, 0x8000, 0x48]);
        return decodeAnsi(memory.subarray(0x8000, memory.indexOf(0, 0x8000)));
    };
    return { files, call, put, view, run, fieldText, heap, memory };
}

test('a created database, filled and committed, reads back from its file', async()=>{
    const { files, call, put, view, run, fieldText } = await setup();
    const path = put('C:\\work\\made.msi');
    assert.equal(await call('MsiOpenDatabaseA', [path, MSIDBOPEN_CREATE, 0x40]), 0);
    const database = view.getUint32(0x40, true);
    await run('CREATE TABLE `Fruit` (`Name` CHAR(32) NOT NULL, `Count` SHORT '
        + 'PRIMARY KEY `Name`)', database);
    await run('INSERT INTO `Fruit` (`Name`, `Count`) VALUES (\'apple\', 3)', database);
    await run('INSERT INTO `Fruit` (`Name`, `Count`) VALUES (\'pear\', 5)', database);
    assert.equal(await call('MsiGetSummaryInformationA', [database, 0, 20, 0x44]), 0);
    const summary = view.getUint32(0x44, true);
    // Wine's suminfo test: no text, or no time, is ERROR_INVALID_PARAMETER.
    assert.equal(await call('MsiSummaryInfoSetPropertyA', [summary, PID_TITLE, VT_LPSTR, 0, 0,
        0]), 87);
    const PID_LASTSAVE_DTM = 13;
    const VT_FILETIME = 64;
    assert.equal(await call('MsiSummaryInfoSetPropertyA', [summary, PID_LASTSAVE_DTM,
        VT_FILETIME, 0, 0, 0]), 87);
    assert.equal(await call('MsiSummaryInfoSetPropertyA', [summary, PID_TITLE, VT_LPSTR, 0, 0,
        put('Fruit basket')]), 0);
    assert.equal(await call('MsiSummaryInfoPersist', [summary]), 0);
    assert.equal(files.stat('C:\\work\\made.msi'), null, 'nothing written before the commit');
    assert.equal(await call('MsiDatabaseCommit', [database]), 0);
    assert.ok(files.stat('C:\\work\\made.msi')?.size > 0);
    assert.equal(files.stat('C:\\work\\made.msi.tmp'), null, 'no temporary file left');

    assert.equal(await call('MsiOpenDatabaseA', [path, MSIDBOPEN_READONLY, 0x40]), 0);
    const again = view.getUint32(0x40, true);
    const query = await run('SELECT `Name`, `Count` FROM `Fruit` ORDER BY `Name`', again);
    const rows = [];
    while (await call('MsiViewFetch', [query, 0x4c]) === 0)
    {
        const record = view.getUint32(0x4c, true);
        rows.push([await fieldText(record, 1),
            await call('MsiRecordGetInteger', [record, 2])]);
    }
    assert.deepEqual(rows, [['apple', 3], ['pear', 5]]);
    assert.equal(await call('MsiGetSummaryInformationA', [again, 0, 0, 0x44]), 0);
    view.setUint32(0x48, 64, true);
    assert.equal(await call('MsiSummaryInfoGetPropertyA', [view.getUint32(0x44, true),
        PID_TITLE, 0x50, 0x54, 0x58, 0x9000, 0x48]), 0);
    assert.equal(decodeAnsi(new Uint8Array(view.buffer, 0x9000, 12)), 'Fruit basket',
        'the summary went with the commit');
});

test('a read-only database commits nothing, and an output path takes the changes', async()=>{
    const { files, call, put, view, run } = await setup();
    const path = put('C:\\work\\base.msi');
    await call('MsiOpenDatabaseA', [path, MSIDBOPEN_CREATE, 0x40]);
    const created = view.getUint32(0x40, true);
    await run('CREATE TABLE `T` (`K` CHAR(8) NOT NULL PRIMARY KEY `K`)', created);
    await call('MsiDatabaseCommit', [created]);
    const before = files.stat('C:\\work\\base.msi').size;

    await call('MsiOpenDatabaseA', [path, MSIDBOPEN_READONLY, 0x40]);
    assert.equal(await call('MsiDatabaseCommit', [view.getUint32(0x40, true)]), 0);
    assert.equal(files.stat('C:\\work\\base.msi').size, before);

    await call('MsiOpenDatabaseA', [path, put('C:\\work\\copy.msi'), 0x40]);
    const edited = view.getUint32(0x40, true);
    await run('INSERT INTO `T` (`K`) VALUES (\'x\')', edited);
    assert.equal(await call('MsiDatabaseCommit', [edited]), 0);
    assert.ok(files.stat('C:\\work\\copy.msi'), 'written to the output path');
    assert.equal(files.stat('C:\\work\\base.msi').size, before, 'the source untouched');
});

test('a table exported to an archive file imports into another database', async()=>{
    const { files, call, put, view, run, fieldText } = await setup();
    await call('MsiOpenDatabaseA', [put('C:\\work\\a.msi'), MSIDBOPEN_CREATE, 0x40]);
    const source = view.getUint32(0x40, true);
    await run('CREATE TABLE `Fruit` (`Name` CHAR(32) NOT NULL, `Count` SHORT '
        + 'PRIMARY KEY `Name`)', source);
    await run('INSERT INTO `Fruit` (`Name`, `Count`) VALUES (\'fig\', 7)', source);
    assert.equal(await call('MsiDatabaseExportA', [source, put('Fruit'), put('C:\\work'),
        put('Fruit.idt')]), 0);
    assert.ok(files.stat('C:\\work\\Fruit.idt'));
    assert.equal(await call('MsiDatabaseExportA', [source, put('Fruit'), put('C:\\nowhere'),
        put('Fruit.idt')]), 161, 'ERROR_BAD_PATHNAME');

    await call('MsiOpenDatabaseA', [put('C:\\work\\b.msi'), MSIDBOPEN_CREATE, 0x40]);
    const target = view.getUint32(0x40, true);
    assert.equal(await call('MsiDatabaseImportA', [target, put('C:\\work'), put('Fruit.idt')]),
        0);
    const query = await run('SELECT `Name`, `Count` FROM `Fruit`', target);
    assert.equal(await call('MsiViewFetch', [query, 0x4c]), 0);
    const record = view.getUint32(0x4c, true);
    assert.deepEqual([await fieldText(record, 1), await call('MsiRecordGetInteger',
        [record, 2])], ['fig', 7]);

    await call('MsiOpenDatabaseA', [put('C:\\work\\c.msi'), MSIDBOPEN_CREATE, 0x40]);
    const merged = view.getUint32(0x40, true);
    assert.equal(await call('MsiDatabaseMergeA', [merged, source, 0]), 0);
    const again = await run('SELECT `Count` FROM `Fruit`', merged);
    assert.equal(await call('MsiViewFetch', [again, 0x4c]), 0, 'merged in');
});

test('MsiRecordSetStream reads a file into a heap block the record holds until it closes',
    async()=>{
        // Past a mebibyte, the volume holds it in pieces: read into one block
        // of the process's heap, as msi.dll reads a file into memory for the
        // stream, never whole into a host array; no room is ERROR_OUTOFMEMORY.
        const { files, call, put, view, heap, memory } = await setup(0x300000);
        const data = Uint8Array.from({ length: (1 << 20) + 5 }, (_, at)=>at * 11 & 0xff);
        const node = files.open('C:\\work\\big.bin', { write: true, create: true });
        files.write(node, 0, data);
        files.close(node);
        const read = files.read;
        files.read = (/** @type {any[]} */ ...args)=>{
            assert.ok(args[2] <= 0x10000, `a read of ${args[2]} bytes: the file read whole`);
            return read.apply(files, args);
        };
        const record = await call('MsiCreateRecord', [1]);
        const before = heap.live.size;
        assert.equal(await call('MsiRecordSetStreamA', [record, 1, put('C:\\work\\big.bin')]), 0);
        assert.equal(heap.live.size, before + 1, 'one heap block, the file in it');
        assert.equal(await call('MsiRecordDataSize', [record, 1]), data.length);
        view.setUint32(0x60, 16, true);
        assert.equal(await call('MsiRecordReadStream', [record, 1, 0x9000, 0x60]), 0);
        assert.deepEqual(memory.subarray(0x9000, 0x9010), data.subarray(0, 16));
        assert.equal(await call('MsiCloseHandle', [record]), 0);
        assert.equal(heap.live.size, before, 'the block goes with the record');

        const tight = await setup();
        const big = tight.files.open('C:\\work\\big.bin', { write: true, create: true });
        tight.files.write(big, 0, data);
        tight.files.close(big);
        assert.equal(await tight.call('MsiRecordSetStreamA', [await tight.call('MsiCreateRecord',
            [1]), 1, tight.put('C:\\work\\big.bin')]), 14, 'ERROR_OUTOFMEMORY');
    });

test('a short database write never replaces the package or loses the ability to retry', async()=>{
    const { files, call, put, view } = await setup();
    const name = 'C:\\work\\short.msi';
    assert.equal(await call('MsiOpenDatabaseA', [put(name), MSIDBOPEN_CREATE, 0x40]), 0);
    const database = view.getUint32(0x40, true);
    const write = files.write;
    files.write = ()=>0;
    assert.equal(await call('MsiDatabaseCommit', [database]), 1627);
    assert.equal(files.stat(name), null);
    assert.equal(files.stat(`${name}.tmp`), null);
    files.write = write;
    assert.equal(await call('MsiDatabaseCommit', [database]), 0);
    assert.ok(files.stat(name)?.size > 0);
});

test('an MSI file replacement keeps the old contents on refusal and can shrink on retry', async()=>{
    const { files } = await setup();
    const name = 'C:\\work\\config.ini';
    assert.ok(writeFile(files, name, Uint8Array.of(1, 2, 3)));
    const write = files.write;
    files.write = ()=>{
        throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
    };
    assert.equal(writeFile(files, name, Uint8Array.of(9, 8, 7, 6)), false);
    const node = files.open(name, { read: true });
    assert.deepEqual(await files.read(node, 0, 3), Uint8Array.of(1, 2, 3));
    files.close(node);
    files.write = write;
    assert.ok(writeFile(files, name, Uint8Array.of(9)));
    assert.equal(files.stat(name).size, 1);
});

test('a stream exported to a file is written in pieces, and is no file on a full disk', async()=>{
    const { files, call, put, view } = await setup();
    const data = Uint8Array.from({ length: (1 << 20) + 5 }, (_, at)=>at * 11 & 0xff);
    /** @param {string} path @param {Uint8Array} bytes */
    const file = (path, bytes)=>{
        const node = files.open(path, { write: true, create: true });
        files.write(node, 0, bytes);
        files.close(node);
    };
    files.mkdir('C:\\work\\Binary');
    file('C:\\work\\Binary\\big.ibd', data);
    file('C:\\work\\Binary.idt', encodeAnsi('Name\tData\r\ns72\tV0\r\nBinary\tName\r\n'
        + 'big\tbig.ibd\r\n'));
    await call('MsiOpenDatabaseA', [put('C:\\work\\a.msi'), MSIDBOPEN_CREATE, 0x40]);
    const database = view.getUint32(0x40, true);
    assert.equal(await call('MsiDatabaseImportA', [database, put('C:\\work'),
        put('Binary.idt')]), 0);
    files.mkdir('C:\\out');
    const { write } = files;
    let largest = 0;
    /** @param {any} node @param {number} at @param {Uint8Array} bytes */
    files.write = (node, at, bytes)=>{
        largest = Math.max(largest, bytes.length);
        return write.call(files, node, at, bytes);
    };
    const exported = ()=>call('MsiDatabaseExportA', [database, put('Binary'), put('C:\\out'),
        put('Binary.idt')]);
    assert.equal(await exported(), 0);
    assert.ok(largest <= 0x10000, `${largest} bytes written at once`);
    const node = files.open('C:\\out\\Binary\\big.ibd', { read: true });
    assert.ok(Buffer.from(await files.read(node, 0, data.length + 1)).equals(data));
    files.close(node);
    files.write = ()=>{
        throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
    };
    assert.equal(await exported(), 1627, 'ERROR_FUNCTION_FAILED');
    assert.equal(files.stat('C:\\out\\Binary\\big.ibd'), null, 'no part of it left');
});

test('a database\'s file is open while a handle reads from it, and closed with the last', async()=>{
    // A setup deletes its package once it opens with no sharing, and asks every three seconds:
    // left open here, the setup never ended.
    const { files, call, put, view, run, fieldText } = await setup();
    const standing = openPaths(files);
    const path = put('C:\\work\\held.msi');
    const handle = (/** @type {number} */ at)=>view.getUint32(at, true);
    await call('MsiOpenDatabaseA', [path, MSIDBOPEN_CREATE, 0x40]);
    const created = handle(0x40);
    await run('CREATE TABLE `T` (`K` CHAR(8) NOT NULL PRIMARY KEY `K`)', created);
    await run('INSERT INTO `T` (`K`) VALUES (\'one\')', created);
    await call('MsiDatabaseCommit', [created]);
    await call('MsiCloseAllHandles', []);
    assert.deepEqual(standing(), [], 'after a commit');

    await call('MsiOpenDatabaseA', [path, MSIDBOPEN_READONLY, 0x40]);
    const database = handle(0x40);
    const query = await run('SELECT `K` FROM `T`', database);
    await call('MsiViewFetch', [query, 0x4c]);
    const record = handle(0x4c);
    await call('MsiGetSummaryInformationA', [database, 0, 0, 0x44]);
    for (const each of [database, handle(0x44), query])
    {
        assert.equal(await call('MsiCloseHandle', [each]), 0);
        assert.deepEqual(standing(), ['C:\\work\\held.msi'], 'the row still reads from it');
    }
    assert.equal(await fieldText(record, 1), 'one');
    assert.equal(await call('MsiCloseHandle', [record]), 0);
    assert.deepEqual(standing(), []);

    await call('MsiGetSummaryInformationA', [0, path, 0, 0x44]);
    await call('MsiCloseHandle', [handle(0x44)]);
    assert.deepEqual(standing(), [], 'a summary by path');
    assert.equal(await call('MsiVerifyPackageA', [path]), 0);
    assert.deepEqual(standing(), [], 'a package looked at');
});
