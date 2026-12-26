/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The adapter is tested against the real filesystem layer rather than a fake of
 * it. A fake would agree with whatever the adapter assumed, which is exactly the
 * disagreement this file exists to catch.
 */

import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { filesystemModule } from '../../filesystem/module.js';
import { createSessionSource } from '../../filesystem/internal/session-source.js';
import { PIECE_SIZE } from '../../filesystem/internal/memory-store.js';
import { freshSpace } from '../../cache/testing.fixture.js';
import {
    createVolume, FETCHED_PIECE_BYTES, MISS_FETCHES, NO_ROOM, readInOrder, readIntoHeap,
    streamFile, truncateTo, withBytes, withFile, withHeldFile, writeAndClose, writeAt,
} from './vfs.js';
import { heapGuest, heapOver, piecesVolume, readIntoPieces } from '../common/guest.fixture.js';
import { logHost } from '../../log/testing.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

async function volume(){
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    // No bundle is mounted in these tests, so a read always answers with bytes;
    // the cast says so once rather than at every call site.
    return { fs, volume: /** @type {any} */ (createVolume(fs, null)) };
}

test('a missing file is an answer, not an exception', async()=>{
    const { volume: vol } = await volume();

    // The surface above turns this into a return value and an error code; it
    // cannot do that if getting there throws.
    assert.equal(vol.stat('C:\\nothing.txt'), null);
    assert.equal(vol.open('C:\\nothing.txt', { read: true }), null);
    assert.equal(vol.remove('C:\\nothing.txt'), false);
    assert.deepEqual(vol.list('C:\\nothing\\*'), []);
});

test('a file is found however the caller spelled it', async()=>{
    // Win32 paths do not distinguish case; the names a bundle stores do. This
    // is what CreateProcess relies on to find `War3.exe` for a launcher that
    // names `war3.exe` -- without it the lookup falls through and the launcher
    // starts whatever the manifest names, which is itself.
    const { volume: vol } = await volume();
    const node = vol.open('C:\\War3.exe', { read: true, write: true, create: true });
    assert.ok(node);
    vol.close(node);

    assert.equal(vol.stat('C:\\war3.exe')?.exists, true);
    assert.equal(vol.stat('C:\\WAR3.EXE')?.exists, true);
});

test('a file written through the adapter reads back through it', async()=>{
    const { volume: vol } = await volume();

    const node = vol.open('C:\\save.dat', { read: true, write: true, create: true });
    assert.ok(node);
    assert.equal(vol.write(node, 0, new Uint8Array([1, 2, 3, 4])), 4);
    vol.close(node);

    const written = vol.stat('C:\\save.dat');
    assert.ok(written && written.modified > 0, 'a write stamps the file with a time');
    assert.deepEqual({ ...written, modified: 0 },
        { exists: true, isDirectory: false, size: 4, modified: 0 });

    const reopened = vol.open('C:\\save.dat', { read: true });
    assert.deepEqual([...vol.read(reopened, 1, 2)], [2, 3],
        'the offset is the one named on the call, not wherever the handle was');
    vol.close(reopened);
});

test('a write into a file whose blocks are not resident waits for them, as a read does', async()=>{
    // A bundled file is copied up on its first write, and the copy reads the
    // blocks under it: when they are absent the layer throws a miss naming
    // them. A launcher that writes into its game's executable must be parked
    // until they arrive, not stopped.
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const absent = [{ index: 7 }];
    let resident = false;
    /** @type {any[]} */
    const fetched = [];
    const bundled = Object.create(fs);
    bundled.write = (/** @type {any} */ node, /** @type {Uint8Array} */ bytes)=>{
        if (!resident)
        {
            throw Object.assign(new Error('not resident'), { code: 'BLOCK_MISS', blocks: absent });
        }
        return fs.write(node, bytes);
    };
    const vol = /** @type {any} */ (createVolume(bundled, async blocks=>{
        fetched.push(...blocks);
        resident = true;
    }));
    const node = vol.open('C:\\game.exe', { read: true, write: true, create: true });
    const bytes = new Uint8Array([1, 2, 3]);

    assert.throws(()=>vol.write(node, 0, bytes), /not resident/,
        'the synchronous write still reports the miss to a caller that cannot wait');
    const pending = vol.writeOrFetch(node, 0, bytes);
    assert.equal(typeof pending?.then, 'function');
    bytes[0] = 9;
    assert.equal(await pending, 3);
    assert.deepEqual(fetched, absent, 'the blocks the miss named are the ones fetched');
    assert.deepEqual([...vol.read(node, 0, 3)], [1, 2, 3],
        'the bytes written are the ones passed at the call');
    vol.close(node);
});

test('a file whose blocks are not resident has its end set once they are, as a write', async()=>{
    // A game sets the end of its own data file (The Sims 2 Legacy Collection,
    // a lot template): the copy up reads the blocks under it, and absent ones
    // stopped the process where a write waits for them.
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const absent = [{ index: 3 }];
    let resident = false;
    /** @type {any[]} */
    const fetched = [];
    const bundled = Object.create(fs);
    bundled.setEndOfFile = (/** @type {any} */ node)=>{
        if (!resident)
        {
            throw Object.assign(new Error('not resident'), { code: 'BLOCK_MISS', blocks: absent });
        }
        return fs.setEndOfFile(node);
    };
    const vol = /** @type {any} */ (createVolume(bundled, async blocks=>{
        fetched.push(...blocks);
        resident = true;
    }));
    const node = vol.open('C:\\lot.package', { read: true, write: true, create: true });
    vol.write(node, 0, new Uint8Array([1, 2, 3, 4]));

    assert.throws(()=>vol.truncate(node, 2), /not resident/,
        'the synchronous cut still reports the miss to a caller that cannot wait');
    const pending = vol.truncateOrFetch(node, 2);
    assert.equal(typeof pending?.then, 'function');
    await pending;
    assert.deepEqual(fetched, absent, 'the blocks the miss named are the ones fetched');
    assert.deepEqual([...vol.read(node, 0, 8)], [1, 2], 'the file ends where it was asked to');
    assert.equal(vol.truncateOrFetch(node, 1), undefined, 'resident: done at once');
    vol.close(node);
});

test('a read larger than the blocks kept at once arrives whole, a piece at a time', async()=>{
    // Where blocks are kept in the heap only a bounded number stay: a program
    // that maps a 241 MiB archive whole needs more than that, and a read
    // that fetched every block before copying any found its first ones
    // evicted by its last.
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const BLOCK = 1 << 20;
    const KEPT = 12;
    const size = 3 * FETCHED_PIECE_BYTES + 12345;
    const writer = createVolume(fs, null);
    const made = writer.open('C:\\archive.ung', { read: true, write: true, create: true });
    const contents = new Uint8Array(size).map((unused, index)=>(index * 7 + (index >>> 20)) & 0xff);
    writer.write(made, 0, contents);
    writer.close(made);

    /** @type {number[]} */
    const resident = [];
    let at = 0;
    const bundled = Object.create(fs);
    /** @param {any} node @param {number} offset @param {any} from */
    const seek = (node, offset, from)=>{
        at = offset;
        return fs.seek(node, offset, from);
    };
    bundled.seek = seek;
    bundled.read = (/** @type {any} */ node, /** @type {number} */ length)=>{
        const end = Math.min(at + length, size);
        const absent = [];
        for (let index = Math.floor(at / BLOCK); index * BLOCK < end; index++)
        {
            if (!resident.includes(index))
            {
                absent.push({ index });
            }
        }
        if (absent.length > 0)
        {
            throw Object.assign(new Error('not resident'), { code: 'BLOCK_MISS', blocks: absent });
        }
        return fs.read(node, length);
    };
    let fetches = 0;
    const vol = /** @type {any} */ (createVolume(bundled, async blocks=>{
        fetches++;
        for (const { index } of blocks)
        {
            resident.push(index);
            if (resident.length > KEPT)
            {
                resident.shift();
            }
        }
    }));
    const node = vol.open('C:\\archive.ung', { read: true });
    const read = await vol.read(node, 0, size);
    assert.equal(read.length, size);
    assert.ok(read.every((/** @type {number} */ byte, /** @type {number} */ index)=>
        byte === contents[index]), 'every byte is the file\'s');
    assert.equal(fetches, Math.ceil(size / FETCHED_PIECE_BYTES), 'one fetch a piece');
    const tail = await vol.read(node, size - 100, 1000);
    assert.equal(tail.length, 100, 'a read past the end stops at it');
    vol.close(node);
});

test('a read whose fetched blocks are gone again before it comes back fetches them again,'
    + ' and one whose fetch never delivers fails saying so', async()=>{
    // A cache in the heap is bounded: another thread's reads, landing between
    // a fetch and the read it was for, push the fetched blocks out, and a read
    // that waited on another read's request finds nothing when that failed.
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const writer = createVolume(fs, null);
    const made = writer.open('C:\\data.dat', { read: true, write: true, create: true });
    const contents = new Uint8Array(4096).map((unused, index)=>index * 13 & 0xff);
    writer.write(made, 0, contents);
    writer.close(made);

    let resident = false;
    const bundled = Object.create(fs);
    bundled.read = (/** @type {any} */ node, /** @type {number} */ length)=>{
        if (!resident)
        {
            throw Object.assign(new Error('not resident'),
                { code: 'BLOCK_MISS', blocks: [{ index: 0 }] });
        }
        return fs.read(node, length);
    };
    /** @param {number} lost  Fetches whose block is gone before the read is back. */
    const reading = async lost=>{
        resident = false;
        let fetches = 0;
        const vol = /** @type {any} */ (createVolume(bundled, async()=>{
            fetches++;
            resident = fetches > lost;
        }));
        const node = vol.open('C:\\data.dat', { read: true });
        try
        {
            return { read: await vol.read(node, 100, 1000), fetches };
        }
        catch (e){
            return { error: /** @type {Error} */ (e).message, fetches };
        }
        finally
        {
            vol.close(node);
        }
    };

    const evicted = await reading(1);
    assert.deepEqual(evicted.read, contents.subarray(100, 1100), 'the read arrives whole');
    assert.equal(evicted.fetches, 2, 'fetched again once');
    const never = await reading(Infinity);
    assert.equal(never.fetches, MISS_FETCHES, 'a bounded number of fetches');
    assert.match(String(never.error), /still absent after/);
});

test('an offset is honoured even when it goes backwards', async()=>{
    const { volume: vol } = await volume();
    const node = vol.open('C:\\a.bin', { read: true, write: true, create: true });

    vol.write(node, 0, new Uint8Array([9, 9, 9, 9]));
    vol.write(node, 2, new Uint8Array([1, 1]));
    assert.deepEqual([...vol.read(node, 0, 4)], [9, 9, 1, 1]);

    // Reading the same range twice must give the same answer: the surface owns
    // the position, so a read here may not move anything the caller can see.
    assert.deepEqual([...vol.read(node, 0, 4)], [9, 9, 1, 1]);
    vol.close(node);
});

test('the five dispositions map to the five behaviours', async()=>{
    const { volume: vol } = await volume();

    const created = vol.open('C:\\x.txt', { write: true, create: true, failIfExists: true });
    assert.ok(created, 'create-new on a missing file');
    vol.write(created, 0, new Uint8Array([7, 7, 7]));
    vol.close(created);

    assert.equal(vol.open('C:\\x.txt', { write: true, create: true, failIfExists: true }), null,
        'create-new on an existing file is a failure, not a truncation');

    const opened = vol.open('C:\\x.txt', { read: true });
    assert.equal(vol.read(opened, 0, 3).length, 3, 'open-existing kept the contents');
    vol.close(opened);

    const truncated = vol.open('C:\\x.txt', { write: true, create: true, truncate: true });
    assert.ok(truncated);
    vol.close(truncated);
    assert.equal(vol.stat('C:\\x.txt')?.size, 0, 'create-always emptied it');

    assert.equal(vol.open('C:\\gone.txt', { write: true, truncate: true }), null,
        'truncate-existing needs the file to exist');
});

test('directories: made, listed, removed, and refused when not empty', async()=>{
    const { volume: vol } = await volume();

    assert.equal(vol.mkdir('C:\\Saves'), true);
    assert.equal(vol.mkdir('C:\\Saves'), false, 'making one twice is not making one');

    const node = vol.open('C:\\Saves\\one.sav', { write: true, create: true });
    vol.close(node);

    assert.deepEqual(vol.list('C:\\Saves').map((/** @type {any} */ entry)=>entry.name), ['one.sav']);
    assert.equal(vol.stat('C:\\Saves')?.isDirectory, true);
    assert.equal(vol.remove('C:\\Saves'), false, 'a directory with something in it stays');

    assert.equal(vol.remove('C:\\Saves\\one.sav'), true);
    assert.equal(vol.remove('C:\\Saves'), true);
});

test('a wildcard filters an enumeration and never opens anything', async()=>{
    const { volume: vol } = await volume();
    for (const name of ['a.sav', 'b.sav', 'notes.txt'])
    {
        vol.close(vol.open(`C:\\${name}`, { write: true, create: true }));
    }

    assert.deepEqual(vol.list('C:\\*.sav').map((/** @type {any} */ entry)=>entry.name).sort(), ['a.sav', 'b.sav']);
    assert.equal(vol.open('C:\\*.sav', { read: true }), null, 'a pattern is not a file name');
});

test('a move that copies blocks not resident waits for them, its partial copy gone', async()=>{
    // A move from the bundle to the overlay copies the file chunk by chunk;
    // the copy meets an absent block, which the layer throws as a miss after
    // the destination was made. The move is undone, the blocks fetched, and
    // it is done again: twice here, a block missing on each of two tries.
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const node = fs.open('C:\\pkg.zip', { write: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(node, new Uint8Array([1, 2, 3]));
    fs.close(node);
    let misses = 2;
    /** @type {any[]} */
    const fetched = [];
    const bundled = Object.create(fs);
    bundled.rename = (/** @type {string} */ from, /** @type {string} */ to)=>{
        if (misses > 0)
        {
            // As the layer leaves it: the destination made, nothing in it.
            fs.close(fs.open(to, { write: true, disposition: fs.Disposition.CREATE_NEW }));
            throw Object.assign(new Error('not resident'),
                { code: 'BLOCK_MISS', blocks: [{ index: misses }] });
        }
        return fs.rename(from, to);
    };
    const vol = /** @type {any} */ (createVolume(bundled, async blocks=>{
        fetched.push(...blocks);
        misses--;
    }));
    const pending = vol.renameOrFetch('C:\\pkg.zip', 'C:\\moved.zip');
    assert.equal(typeof pending?.then, 'function', 'the move waits');
    assert.equal(await pending, true);
    assert.deepEqual(fetched.map(block=>block.index), [2, 1]);
    assert.equal(vol.stat('C:\\pkg.zip'), null);
    const moved = vol.open('C:\\moved.zip', { read: true });
    assert.deepEqual([...vol.read(moved, 0, 3)], [1, 2, 3]);
    vol.close(moved);
    assert.equal(vol.renameOrFetch('C:\\a.dat', 'C:\\b.dat'), false, 'nothing to move');
});

/**
 * A volume whose C: stands on a session read a piece at a time
 * (`session-source.js`), keeping no piece past the next fetch, and a counted
 * fetch.
 *
 * @param {Record<string, Uint8Array>} contents  by path under C:
 */
async function onSession(contents){
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const session = createSessionSource(Object.entries(contents).map(([path, bytes])=>({ path,
        file: { path: `C:\\${path}`, size: bytes.length,
            read: async(offset = 0, length = bytes.length - offset)=>
                bytes.slice(offset, offset + length) } })), { kept: freshSpace('session') });
    fs.mount('C', { source: session });
    const counted = { fetches: 0 };
    const vol = /** @type {any} */ (createVolume(fs, async blocks=>{
        counted.fetches++;
        await session.fetch(blocks);
    }));
    return { vol, counted };
}

/** @param {number} size @param {number} seed */
const pattern = (size, seed)=>new Uint8Array(size).map((unused, at)=>(at * 29 + seed) & 0xff);

test('a write into a file of many absent pieces copies it up, fetching each as it comes to it',
    async()=>{
        // A copy up stops at each piece it lacks and goes on from there: each
        // miss names a piece never fetched, which is the write going further,
        // not a fetch that did not deliver.
        const big = pattern(6 * PIECE_SIZE + 3, 1);
        const { vol, counted } = await onSession({ 'Saves\\slot1.sav': big });
        const node = vol.open('C:\\Saves\\slot1.sav', { read: true, write: true });
        assert.equal(await vol.writeOrFetch(node, PIECE_SIZE + 2, new Uint8Array([9, 9])), 2);
        assert.equal(counted.fetches, 7, 'a fetch a piece');
        const expected = big.slice();
        expected.set([9, 9], PIECE_SIZE + 2);
        assert.deepEqual(await vol.read(node, 0, big.length), expected);
        vol.close(node);
    });

test('a directory moved while its files\' pieces are absent is moved whole, its folders too',
    async()=>{
        const a = pattern(2 * PIECE_SIZE + 1, 2);
        const b = pattern(PIECE_SIZE + 9, 3);
        const { vol } = await onSession({
            'Cache\\a.ni.dll': a, 'Cache\\Sub\\b.ni.dll': b, 'Cache\\Sub\\c.txt': pattern(5, 4),
        });
        assert.equal(await vol.renameOrFetch('C:\\Cache', 'C:\\Cache.old'), true);
        assert.equal(vol.stat('C:\\Cache'), null, 'nothing left at the old name');
        /** @type {[string, Uint8Array][]} */
        const moved = [['C:\\Cache.old\\a.ni.dll', a], ['C:\\Cache.old\\Sub\\b.ni.dll', b],
            ['C:\\Cache.old\\Sub\\c.txt', pattern(5, 4)]];
        for (const [path, bytes] of moved)
        {
            const node = vol.open(path, { read: true });
            assert.deepEqual(await vol.read(node, 0, bytes.length), bytes, path);
            vol.close(node);
        }
    });

test('renaming moves the bytes and leaves nothing behind', async()=>{
    const { volume: vol } = await volume();
    const node = vol.open('C:\\old.dat', { write: true, create: true });
    vol.write(node, 0, new Uint8Array([4, 5, 6]));
    vol.close(node);

    assert.equal(vol.rename('C:\\old.dat', 'C:\\new.dat'), true);
    assert.equal(vol.stat('C:\\old.dat'), null);

    const moved = vol.open('C:\\new.dat', { read: true });
    assert.deepEqual([...vol.read(moved, 0, 3)], [4, 5, 6]);
    vol.close(moved);

    assert.equal(vol.rename('C:\\missing.dat', 'C:\\anything.dat'), false);
});

test('a device is not a file, and saying so is not an exception', async()=>{
    const { volume: vol } = await volume();

    // A program that opens NUL expects a handle that swallows writes, not a
    // file called NUL in the current directory. The surface answers it; what
    // matters here is that asking does not blow up on the way.
    assert.equal(vol.open('NUL', { write: true }), null);
    assert.equal(vol.stat('CON'), null);
});

test('a second writer gets in when the first agreed to share writing, and not otherwise', async()=>{
    const { fs, volume: vol } = await volume();
    const first = vol.open('C:\\pkg.dat',
        { read: true, write: true, create: true, shareWrite: true });
    assert.notEqual(first, null);
    assert.notEqual(vol.open('C:\\pkg.dat', { read: true, write: true, shareWrite: true }), null,
        'both agreed to share writing');

    const lone = vol.open('C:\\lone.dat', { read: true, write: true, create: true });
    assert.notEqual(lone, null);
    assert.equal(vol.open('C:\\lone.dat', { read: true, write: true, shareWrite: true }), null,
        'the first open shared no writing');
    await filesystemModule.dispose();
    void fs;
});

test('attributes a program set follow the name through a rename and go with a delete', async()=>{
    // The filesystem keeps no attribute bits; kernel32's file tests set
    // read-only, rename the file and expect it read-only still, and a file
    // made again under a deleted name to be an ordinary one.
    const { volume: vol } = await volume();
    vol.mkdir('C:\\dir');
    vol.close(vol.open('C:\\dir\\a.txt', { read: true, write: true, create: true }));

    assert.equal(vol.setAttributes('C:\\DIR\\A.TXT', 0x21), true);
    assert.equal(vol.stat('c:\\dir\\a.txt')?.attributes, 0x21, 'whatever the spelling');
    assert.equal(vol.list('C:\\dir', '*')[0].attributes, 0x21, 'a listing says so too');

    assert.equal(vol.rename('C:\\dir', 'C:\\moved'), true);
    assert.equal(vol.stat('C:\\moved\\a.txt')?.attributes, 0x21, 'carried with its directory');

    assert.equal(vol.remove('C:\\moved\\a.txt'), true);
    vol.close(vol.open('C:\\moved\\a.txt', { read: true, write: true, create: true }));
    assert.equal(vol.stat('C:\\moved\\a.txt')?.attributes, undefined);
    assert.equal(vol.setAttributes('C:\\nothing', 1), false, 'no name, nothing to carry them');
});

test('a watch is told what happened to which name, below the directory it watches', async()=>{
    const { volume: vol } = await volume();
    assert.ok(vol.mkdir('C:\\Watched'));
    /** @type {{ action: number, name: string }[][]} */
    const told = [];
    const all = 0x1f;
    const watch = vol.watch('C:\\watched', true, all, (/** @type {any} */ records)=>{
        told.push(records);
    }, ()=>true);

    assert.ok(vol.mkdir('C:\\Watched\\Sub'));
    const node = vol.open('C:\\Watched\\Sub\\Save.dat', { read: true, write: true, create: true });
    vol.write(node, 0, new Uint8Array([1]));
    vol.close(node);
    assert.ok(vol.rename('C:\\Watched\\Sub\\Save.dat', 'C:\\Watched\\Save.dat'));
    assert.ok(vol.rename('C:\\Watched\\Save.dat', 'C:\\Elsewhere.dat'));
    assert.equal(vol.remove('C:\\Watched\\Sub'), true);
    assert.deepEqual(told, [
        [{ action: 1, name: 'Sub' }],
        [{ action: 1, name: 'Sub\\Save.dat' }],
        [{ action: 3, name: 'Sub\\Save.dat' }],
        [{ action: 4, name: 'Sub\\Save.dat' }, { action: 5, name: 'Save.dat' }],
        [{ action: 2, name: 'Save.dat' }],
        [{ action: 2, name: 'Sub' }],
    ], 'added, modified, a rename by both names, a rename out of the watch as a removal');
    watch.close();

    const own = /** @type {any[]} */ ([]);
    vol.watch('C:\\Watched', false, 0x2, (/** @type {any} */ records)=>own.push(records),
        ()=>true);
    assert.ok(vol.rename('C:\\Watched', 'C:\\Moved'));
    assert.deepEqual(own, [], 'the watched directory moved is not told');
});

test('a hard link is one file: bytes, attributes, count and identity shared', async()=>{
    const { volume: vol } = await volume();
    const node = vol.open('C:\\A.DAT', { read: true, write: true, create: true });
    vol.write(node, 0, Uint8Array.of(1, 2, 3));
    vol.close(node);
    assert.equal(vol.link('C:\\B.DAT', 'C:\\A.DAT'), null);
    const a = vol.stat('C:\\A.DAT');
    const b = vol.stat('C:\\b.dat');
    assert.deepEqual([a?.links, b?.links, a?.identity === b?.identity], [2, 2, true]);
    vol.setAttributes('C:\\B.DAT', 0x21);
    assert.equal(vol.stat('C:\\A.DAT')?.attributes, 0x21, 'the attributes are the file\'s');

    const other = vol.open('C:\\B.DAT', { read: true, write: true });
    vol.write(other, 0, Uint8Array.of(9));
    vol.close(other);
    const reader = vol.open('C:\\A.DAT', { read: true });
    assert.deepEqual([...(/** @type {Uint8Array} */ (vol.read(reader, 0, 3)))], [9, 2, 3]);
    vol.close(reader);

    assert.equal(vol.link('C:\\A.DAT', 'C:\\B.DAT'), 'ALREADY_EXISTS');
    assert.equal(vol.link('C:\\C.DAT', 'C:\\NONE.DAT'), 'NOT_FOUND');
    vol.mkdir('C:\\DIR');
    assert.equal(vol.link('C:\\D.DAT', 'C:\\DIR'), 'ACCESS_DENIED');
    assert.equal(vol.remove('C:\\A.DAT'), true);
    assert.deepEqual([vol.stat('C:\\B.DAT')?.links, vol.stat('C:\\B.DAT')?.size], [undefined, 3],
        'one name left: an ordinary file');
});

test('a file is renamed or deleted only while every open with access shares deletion', async()=>{
    const { volume: vol, fs } = await volume();
    const made = vol.open('C:\\F.DAT', { read: true, write: true, create: true });
    vol.close(made);

    const holding = vol.open('C:\\F.DAT', { read: true, delete: true, shareDelete: false });
    assert.equal(vol.removalRefused('C:\\F.DAT'), 'SHARING_VIOLATION');
    assert.throws(()=>fs.rename('C:\\F.DAT', 'C:\\G.DAT'), { code: 'SHARING_VIOLATION' });
    assert.throws(()=>fs.deleteFile('C:\\F.DAT'), { code: 'SHARING_VIOLATION' });
    assert.equal(vol.isOpen('C:\\F.DAT'), true);
    vol.close(holding);

    // Sharing deletion, or holding no access at all, keeps nobody out.
    const sharing = vol.open('C:\\F.DAT', { read: true, shareDelete: true });
    assert.equal(vol.removalRefused('C:\\F.DAT'), null);
    vol.close(sharing);
    const layerReader = vol.open('C:\\F.DAT', { read: true });
    assert.equal(vol.removalRefused('C:\\F.DAT'), null,
        'a reader that says nothing of deletion, a layer\'s own, shares it');
    vol.close(layerReader);
    const refusing = vol.open('C:\\F.DAT', { read: true, shareDelete: false });
    assert.equal(vol.removalRefused('C:\\F.DAT'), 'SHARING_VIOLATION');
    vol.close(refusing);
    const attributesOnly = fs.open('C:\\F.DAT', { read: false, shareRead: false });
    assert.equal(vol.removalRefused('C:\\F.DAT'), null);
    const second = fs.open('C:\\F.DAT', { read: true, write: true });
    assert.notEqual(second, null, 'an open with no access refuses nothing, nor is refused');
    fs.close(second);
    fs.close(attributesOnly);
    assert.equal(vol.rename('C:\\F.DAT', 'C:\\G.DAT'), true);
    assert.equal(vol.isOpen('C:\\G.DAT'), false);
});

test('a section holds its file on its own terms once the file\'s handle is closed', async()=>{
    const { volume: vol } = await volume();
    const made = vol.open('C:\\M.DAT', { read: true, write: true, create: true });
    vol.write(made, 0, Uint8Array.of(0x4d, 0x5a, 0, 0));
    vol.close(made);
    /** @param {'readonly' | 'readwrite' | 'image'} kind */
    const mapped = kind=>{
        const file = vol.open('C:\\M.DAT', { read: true, write: true, shareRead: false });
        const own = vol.section(file, kind);
        vol.close(file);
        return own;
    };
    /** @param {any} mode */
    const opens = mode=>{
        const node = vol.open('C:\\M.DAT', mode);
        if (node)
        {
            vol.close(node);
        }
        return node !== null || vol.refusal();
    };

    let section = mapped('readonly');
    assert.equal(vol.mappedAs('C:\\M.DAT'), 'readonly');
    assert.equal(opens({ read: true, write: true, shareRead: false }), true,
        'a read-only section refuses nobody, the handle it came from gone');
    assert.deepEqual([...(/** @type {Uint8Array} */ (vol.read(section, 0, 2)))], [0x4d, 0x5a]);
    vol.close(section);
    assert.equal(vol.mappedAs('C:\\M.DAT'), null);

    section = mapped('readwrite');
    assert.equal(opens({ read: true }), 'SHARING_VIOLATION', 'it writes: others share writing');
    assert.equal(opens({ read: true, shareWrite: true }), true);
    vol.close(section);

    section = mapped('image');
    assert.equal(opens({ read: true, shareRead: false }), true, 'an image refuses only writers');
    assert.equal(opens({ read: true, write: true, shareWrite: true }), 'SHARING_VIOLATION');
    vol.close(section);
});

test('a name renamed to itself in other letters is respelled, its contents kept', async()=>{
    const { volume: vol } = await volume();
    const made = vol.open('C:\\Remove Me', { read: true, write: true, create: true });
    vol.write(made, 0, Uint8Array.of(7));
    vol.close(made);
    assert.equal(vol.rename('C:\\Remove Me', 'C:\\Remove Me'), true, 'its own name: nothing to do');
    assert.equal(vol.rename('C:\\Remove Me', 'C:\\remove me'), true);
    assert.deepEqual(vol.list('C:\\', '*').map((/** @type {any} */ entry)=>entry.name),
        ['remove me']);
    assert.equal(vol.stat('C:\\REMOVE ME')?.size, 1);

    assert.equal(vol.mkdir('C:\\Dir'), true);
    const inside = vol.open('C:\\Dir\\F', { write: true, create: true });
    vol.close(inside);
    assert.equal(vol.rename('C:\\Dir', 'C:\\DIR'), true);
    assert.deepEqual(vol.list('C:\\', 'd*').map((/** @type {any} */ entry)=>entry.name), ['DIR']);
    assert.equal(vol.stat('C:\\dir\\f')?.exists, true, 'what was in it, still in it');
});

test('a large range read again is handed where the volume holds it, no copy kept beside it',
    async()=>{
        // An engine maps its executable whole hundreds of times while it loads.
        // Its bytes are already the run cache's (a bundle's blocks decoded, the
        // page file's pieces): a copy of the range kept beside them held up to
        // 128 MiB a range twice.
        const { volume: vol } = await volume();
        const path = 'C:\\game.exe';
        const size = 2 * PIECE_SIZE + 4097;
        const byte = (/** @type {number} */ at)=>(at * 7 + 3) & 255;
        const node = vol.open(path, { read: true, write: true, create: true });
        vol.write(node, 0, Uint8Array.from({ length: size }, (_, at)=>byte(at)));
        vol.setModified(path, Date.now() - 60000);
        const into = ()=>{
            /** @type {ArrayBufferLike[]} */
            const buffers = [];
            const out = new Uint8Array(size);
            /** @param {Uint8Array} bytes @param {number} at */
            const put = (bytes, at)=>{
                buffers.push(bytes.buffer);
                out.set(bytes, at);
            };
            return { count: vol.readInto(node, 0, size, put), out, buffers };
        };
        const first = into();
        into();
        const third = into();
        assert.equal(third.count, size);
        assert.ok(third.out.every((value, at)=>value === byte(at)), 'every byte where it was');
        assert.deepEqual(third.buffers, first.buffers,
            'read again from the volume\'s own pieces, not from a copy of the range');
        assert.equal(vol.read(node, 0, size).length, size);
        vol.close(node);
    });

test('readInto of a file the program wrote hands the volume\'s bytes where they lie', async()=>{
    // ReadFile copies a read into guest memory: the volume's answer in bytes
    // of its own first was a second copy of every read, made and let go.
    const { volume: vol } = await volume();
    const node = vol.open('C:\\save.dat', { read: true, write: true, create: true });
    vol.write(node, 0, Uint8Array.from({ length: 300 }, (_, at)=>at & 255));
    const into = ()=>{
        /** @type {ArrayBufferLike[]} */
        const buffers = [];
        const out = new Uint8Array(200);
        /** @param {Uint8Array} bytes @param {number} at */
        const put = (bytes, at)=>{
            buffers.push(bytes.buffer);
            out.set(bytes, at);
        };
        const count = vol.readInto(node, 50, 200, put);
        return { count, out, buffers };
    };
    const first = into();
    const second = into();
    assert.equal(first.count, 200);
    assert.ok(first.out.every((value, at)=>value === ((at + 50) & 255)));
    assert.equal(first.buffers.length, 1);
    assert.equal(second.buffers[0], first.buffers[0],
        'both reads handed the file\'s own bytes, not a copy each');
    vol.close(node);
});

test('readInto whose blocks are not resident hands them once fetched, with no array of the range',
    async()=>{
        // A file read into guest memory (a profile, a texture) from a bundle:
        // the range joined into an array of its own first was a second copy.
        const fs = await filesystemModule.create({ pageFile: await testPageFile() },
            await logHost());
        const writer = createVolume(fs, null);
        const made = writer.open('C:\\data.dat', { read: true, write: true, create: true });
        const contents = new Uint8Array(3 * PIECE_SIZE + 77).map((unused, at)=>at * 13 & 0xff);
        writer.write(made, 0, contents);
        writer.close(made);
        let resident = false;
        const bundled = Object.create(fs);
        bundled.readInto = (/** @type {any[]} */ ...args)=>{
            if (!resident)
            {
                throw Object.assign(new Error('not resident'),
                    { code: 'BLOCK_MISS', blocks: [{ index: 0 }] });
            }
            return fs.readInto(...args);
        };
        bundled.read = ()=>{
            throw new Error('an array of the range');
        };
        const vol = /** @type {any} */ (createVolume(bundled, async()=>{
            resident = true;
        }));
        const node = vol.open('C:\\data.dat', { read: true });
        const out = new Uint8Array(contents.length);
        let largest = 0;
        /** @param {Uint8Array} bytes @param {number} at */
        const put = (bytes, at)=>{
            largest = Math.max(largest, bytes.length);
            out.set(bytes, at);
        };
        const count = await vol.readInto(node, 0, contents.length, put);
        vol.close(node);
        assert.equal(count, contents.length);
        assert.deepEqual(out, contents);
        assert.ok(largest <= PIECE_SIZE, 'handed in the volume\'s own pieces');
    });

test('a file read for parsing goes into the program heap where the volume holds it in pieces',
    async()=>{
        // Windows reads a file it parses into the process: our counterpart is
        // a heap block in guest memory, parsed in place and freed after.
        const memory = new Uint8Array(8 << 20);
        const guest = heapGuest(memory);
        const heap = heapOver(1 << 20, 8 << 20);
        const file = new Uint8Array((1 << 20) + 4097).map((unused, at)=>at * 7 & 0xff);
        const files = { readInto: readIntoPieces(()=>file) };
        /** @type {Uint8Array | null} */
        let seen = null;
        const answer = withBytes(files, { heap, guest }, null, 0, file.length, bytes=>{
            seen = bytes;
            return bytes.length;
        });
        assert.equal(answer, file.length);
        assert.equal(/** @type {Uint8Array} */ (/** @type {unknown} */ (seen)).buffer,
            memory.buffer, 'parsed in guest memory, not in an array of its own');
        assert.deepEqual(seen, file);
        assert.equal(heap.live.size, 0, 'the block freed');

        const late = await withBytes({ readInto: (node, offset, length, put)=>Promise.resolve()
            .then(()=>readIntoPieces(()=>file)(node, offset, length, put)) },
        { heap, guest }, null, 0, file.length, bytes=>bytes[1]);
        assert.equal(late, 7, 'a read that waited for its blocks parses once they are here');
        assert.equal(heap.live.size, 0);

        const full = { heap: { allocate: ()=>0, free(){} }, guest };
        assert.equal(withBytes(files, full, null, 0, file.length, ()=>1), NO_ROOM);
        assert.equal(withBytes({ readInto: readIntoPieces(()=>file.subarray(0, 100)) }, full, null,
            0, 100, bytes=>bytes.length), 100, 'one piece is parsed in place, no room needed');
    });

test('a file read by name is closed whether it was there to read or not', async()=>{
    const memory = new Uint8Array(4 << 20);
    const heap = heapOver(1 << 20, 4 << 20);
    const file = new Uint8Array((1 << 20) + 9).fill(3);
    /** @type {string[]} */
    const events = [];
    const files = {
        stat: (/** @type {string} */ path)=>(path === 'C:\\dir' ? { isDirectory: true, size: 0 }
            : path === 'C:\\file' ? { isDirectory: false, size: file.length } : null),
        open: (/** @type {string} */ path)=>{
            events.push(`open ${path}`);
            return { path };
        },
        close: (/** @type {{ path: string }} */ node)=>events.push(`close ${node.path}`),
        readInto: readIntoPieces(()=>file),
    };
    const memoryOf = { heap, guest: heapGuest(memory) };
    assert.equal(withFile(files, memoryOf, 'C:\\none', bytes=>bytes.length), null);
    assert.equal(withFile(files, memoryOf, 'C:\\dir', bytes=>bytes.length), null);
    assert.equal(withFile(files, memoryOf, 'C:\\file', bytes=>bytes[0] + bytes.length), 3
        + file.length);
    assert.equal(withFile(files, memoryOf, 'C:\\file', bytes=>bytes.length, 14), 14,
        'its first bytes alone where asked');
    assert.deepEqual(events, ['open C:\\file', 'close C:\\file', 'open C:\\file',
        'close C:\\file']);
    assert.equal(heap.live.size, 0);
});

test('a use that answers later is refused: its bytes are the volume\'s only while it runs', ()=>{
    // A judgement that waited (an installer database's streams) read a piece
    // of the volume after it was handed back, when another thread may have
    // put something else there.
    const memory = new Uint8Array(4 << 20);
    const guest = heapGuest(memory);
    const heap = heapOver(1 << 20, 4 << 20);
    const small = new Uint8Array(100).fill(1);
    const large = new Uint8Array((1 << 20) + 1).fill(2);
    const later = async(/** @type {Uint8Array} */ bytes)=>bytes[0];
    assert.throws(()=>withBytes({ readInto: readIntoPieces(()=>small) }, { heap, guest }, null, 0,
        small.length, later), /answered later/, 'in place');
    assert.throws(()=>withBytes({ readInto: readIntoPieces(()=>large) }, { heap, guest }, null, 0,
        large.length, later), /answered later/, 'in the heap');
    assert.equal(heap.live.size, 0, 'the block let go all the same');
});

test('a range read in order is handed each byte once, though a miss hands pieces again', ()=>{
    const file = Uint8Array.from({ length: 300 }, (_, at)=>at & 0xff);
    /** @type {number[]} */
    const taken = [];
    const files = {
        /**
         * @param {any} node @param {number} offset @param {number} length
         * @param {(b: Uint8Array, at: number) => void} put
         */
        readInto(node, offset, length, put){
            // The first 200 handed, then the whole again from the start, as after a miss.
            put(file.subarray(offset, offset + 100), 0);
            put(file.subarray(offset + 100, offset + 200), 100);
            put(file.subarray(offset, offset + 150), 0);
            put(file.subarray(offset + 150, offset + length), 150);
            return length;
        },
    };
    assert.equal(readInOrder(files, null, 0, 300, bytes=>taken.push(...bytes)), 300);
    assert.deepEqual(taken, [...file]);
});

test('a file held for a use that waits lies in a heap block until the use is done', async()=>{
    // A D3DX loader decodes the file it read across waits, then frees it.
    const memory = new Uint8Array(4 << 20);
    const heap = heapOver(1 << 20, 4 << 20);
    const file = Uint8Array.from({ length: 300000 }, (_, at)=>at & 0xff);
    /** @type {string[]} */
    const events = [];
    const files = {
        stat: (/** @type {string} */ path)=>(path === 'C:\\file'
            ? { isDirectory: false, size: file.length } : null),
        open: ()=>({}),
        close: ()=>events.push('close'),
        readInto: readIntoPieces(()=>file),
    };
    const memoryOf = { heap, guest: heapGuest(memory) };
    assert.equal(await withHeldFile(files, memoryOf, 'C:\\none', ()=>1), null);
    const answer = await withHeldFile(files, memoryOf, 'C:\\file', async bytes=>{
        await new Promise(settled=>setTimeout(settled, 1));
        assert.ok(liesIn(bytes, memory), 'in the program\'s memory');
        assert.equal(heap.live.size, 1, 'its block held while the use waits');
        return bytes.every((value, at)=>value === file[at]) ? bytes.length : -1;
    });
    assert.equal(answer, file.length);
    assert.equal(heap.live.size, 0, 'freed once the use is done');
    assert.equal(await withHeldFile(files, { heap: { allocate: ()=>0, free(){} },
        guest: heapGuest(memory) }, 'C:\\file', ()=>1), NO_ROOM);
    assert.deepEqual(events, ['close', 'close']);
});

test('a file kept by an object lies in a heap block its owner frees', async()=>{
    // A WIC colour context keeps its profile for as long as it lives.
    const memory = new Uint8Array(4 << 20);
    const heap = heapOver(1 << 20, 4 << 20);
    const file = Uint8Array.from({ length: (1 << 20) + 5 }, (_, at)=>at * 3 & 0xff);
    const files = piecesVolume({ 'C:\\file': file });
    const memoryOf = { heap, guest: heapGuest(memory) };
    assert.equal(await readIntoHeap(files, memoryOf, 'C:\\none'), null);
    const block = await readIntoHeap(files, memoryOf, 'C:\\file');
    assert.ok(block && block !== NO_ROOM);
    assert.equal(block.size, file.length);
    assert.deepEqual(memory.subarray(block.at, block.at + block.size), file);
    assert.deepEqual([...heap.live], [block.at], 'the block is the caller\'s until it frees it');
    assert.equal(files.opened.size, 0, 'the file closed once read');
    assert.equal(await readIntoHeap(files, { heap: { allocate: ()=>0, free(){} },
        guest: heapGuest(memory) }, 'C:\\file'), NO_ROOM);
    assert.equal(files.opened.size, 0);
});

test('a file streamed by name is handed in order, each byte once, and closed', ()=>{
    const file = Uint8Array.from({ length: (1 << 20) + 7 }, (_, at)=>at * 5 & 0xff);
    const files = piecesVolume({ 'C:\\file': file });
    let largest = 0;
    let sum = 0;
    let count = 0;
    assert.equal(streamFile(files, 'C:\\file', bytes=>{
        largest = Math.max(largest, bytes.length);
        bytes.forEach((value, at)=>{
            sum += value === file[count + at] ? 1 : 0;
        });
        count += bytes.length;
    }), file.length);
    assert.equal(sum, file.length);
    assert.ok(largest <= 0x10000, 'in the volume\'s pieces, never the file whole');
    assert.equal(streamFile(files, 'C:\\none', ()=>{}), null);
    assert.equal(files.opened.size, 0);
});

test('a split file occupies one Cellar range through the last consumer, even on failure',
    async()=>{
        const run = await trackedRun();
        const guest = heapGuest(new Uint8Array(0x1000));
        guest.run = run;
        guest.contiguous = ()=>assert.fail('borrowed guest storage for an owned file');
        guest.view = ()=>assert.fail('joined a file in guest memory');
        const memory = { guest, heap: heapOver(0x100, 0x1000) };
        const file = Uint8Array.of(1, 2, 3, 4);
        const files = {
            stat: ()=>({ size: 4, isDirectory: false }),
            open: ()=>({}),
            close(){},
            /** @type {import('./vfs.js').ReadsInto['readInto']} */
            readInto: async(node, offset, length, put)=>{
                put(file.subarray(0, 2), 0);
                assert.equal(run.count(), 1);
                await Promise.resolve();
                put(file.subarray(2), 2);
                return 4;
            },
        };
        assert.equal(await withBytes(files, memory, null, 0, 4, bytes=>{
            assert.deepEqual(bytes, file);
            assert.equal(run.count(), 1);
            return 7;
        }), 7);
        assert.equal(run.count(), 0);
        await assert.rejects(withHeldFile(files, memory, 'file', async bytes=>{
            await Promise.resolve();
            assert.deepEqual(bytes, file);
            assert.equal(run.count(), 1);
            throw new Error('consumer failed');
        }), /consumer failed/);
        assert.equal(run.count(), 0);
        files.close = ()=>{ throw new Error('close failed'); };
        await assert.rejects(withHeldFile(files, memory, 'file', ()=>0), /close failed/);
        run.close();
    });

test('volume refusals report a short transfer and close owned outputs even on a fault', ()=>{
    const node = {};
    let closed = 0;
    let code = 'DISK_FULL';
    const refuse = ()=>{ throw Object.assign(new Error(code), { code }); };
    const files = { write: refuse, truncate: refuse,
        close: (/** @type {any} */ held)=>{ assert.equal(held, node); closed++; } };
    const bytes = Uint8Array.of(1, 2, 3);
    assert.equal(writeAt(files, node, 2, bytes), 0);
    assert.equal(truncateTo(files, node, 7), false);
    assert.equal(writeAndClose(files, node, bytes), false);
    assert.equal(writeAndClose({ ...files, write: ()=>2 }, node, bytes), false);
    assert.equal(writeAndClose({ ...files, write: ()=>3 }, node, bytes), true);
    assert.equal(closed, 3);
    code = 'BLOCK_MISS';
    assert.throws(()=>writeAndClose(files, node, bytes), /BLOCK_MISS/);
    assert.throws(()=>truncateTo(files, node, 7), /BLOCK_MISS/);
    assert.equal(closed, 4);
});

test('a read of a piece the program wrote that has no room to come back in the call is made again'
    + ' once the call is over, and said a loss only as it is given up', async()=>{
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const writer = createVolume(fs, null);
    const node = writer.open('C:\\data.dat', { read: true, write: true, create: true });
    const contents = Uint8Array.from({ length: 4096 }, (_, at)=>at * 13 & 0xff);
    writer.write(node, 0, contents);
    let refused = 0;
    let said = 0;
    let inCall = true;
    const short = Object.create(fs);
    /** @type {(most: number) => Promise<number[]>} */
    const reading = async most=>{
        refused = said = 0;
        inCall = true;
        short.readInto = (/** @type {any[]} */ ...asked)=>{
            if (inCall || refused < most)
            {
                refused++;
                throw Object.assign(new Error('no room to bring it back'),
                    { code: 'PIECE_AWAY', say: ()=>said++ });
            }
            return fs.readInto(...asked);
        };
        const into = new Uint8Array(4096);
        const answer = createVolume(short, null).readInto(node, 0, 4096,
            (bytes, at)=>into.set(bytes, at));
        inCall = false;
        assert.equal(await answer, 4096);
        return [...into];
    };
    assert.deepEqual(await reading(0), [...contents]);
    assert.equal(said, 0);
    await assert.rejects(reading(100), /no room to bring it back/);
    assert.equal(said, 1);
    writer.close(node);
});
