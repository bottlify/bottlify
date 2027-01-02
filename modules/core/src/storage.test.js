/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from './process/page-file.fixture.js';
import { exitVolume, receivedVolume } from './host/exit-volume.js';
import { PIECE_SIZE, piecesOf } from './layers/filesystem/internal/memory-store.js';
import { createMemoryStore } from './layers/filesystem/internal/memory-store.fixture.js';
import { createFilesystemModule } from './layers/filesystem/module.js';
import {
    coalescedSaver, inflateRaw, localStorageSession,
    normaliseSession, opfsSession, packSession, resolveStorage, unpackSession,
} from './storage.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { FilesUnread } from './system/files-unread.js';
import { logHost } from './layers/log/testing.fixture.js';

/** @param {number} size @param {number} fill */
const bytes = (size, fill)=>new Uint8Array(size).fill(fill);

test('a deflated block is inflated through the stream, with no Blob made for it', async()=>{
    const { deflateRawSync } = await import('node:zlib');
    const plain = new Uint8Array(300000).map((_, at)=>(at * 7) & 0xff);
    const packed = new Uint8Array(deflateRawSync(plain));
    const shared = new Uint8Array(new SharedArrayBuffer(packed.length));
    shared.set(packed);
    const Blob = globalThis.Blob;
    // WebKit keeps every Blob's bytes in a file on the disk: none may be made.
    globalThis.Blob = /** @type {any} */ (class { constructor(){
        throw new Error('a Blob was made');
    } });
    try
    {
        assert.deepEqual(await inflateRaw(packed), plain);
        assert.deepEqual(await inflateRaw(shared), plain, 'a view of shared memory');
        await assert.rejects(inflateRaw(new Uint8Array([1, 2, 3])), 'a broken stream is an error');
    }
    finally
    {
        globalThis.Blob = Blob;
    }
});

test('a session survives being packed and unpacked', async()=>{
    const files = [
        { path: 'C:\\Save\\game1.sav', bytes: bytes(4096, 0x41) },
        { path: 'C:\\Config.wtf', bytes: new Uint8Array([1, 2, 3]) },
        { path: 'C:\\empty.dat', bytes: new Uint8Array(0) },
    ];

    const back = await unpackSession(await packSession(files));
    assert.equal(back.files.length, 3);
    for (const [index, file] of files.entries())
    {
        assert.equal(back.files[index].path, file.path);
        assert.deepEqual([...back.files[index].bytes], [...file.bytes]);
    }
    assert.equal(back.registry, null, 'a bare list of files is a session with no registry');
});

test('the registry travels with the files and never becomes one of them', async()=>{
    // A program's settings and its name live in the registry as often as in a
    // file; a session that carried only the files forgot them on every start.
    const registry = { roots: [{ id: 0x80000001, key: { name: 'HKEY_CURRENT_USER', values: [
        { name: 'Player', type: 1, data: [65, 0] }], keys: [] } }] };
    const files = [{ path: 'C:\\Config.wtf', bytes: new Uint8Array([1]) }];

    const back = await unpackSession(await packSession({ files, registry }));
    assert.deepEqual(back.registry, registry);
    assert.deepEqual(back.files.map(file=>file.path), ['C:\\Config.wtf'],
        'the registry is not a file a caller could write to the volume');
    assert.deepEqual(normaliseSession(files), { files, registry: null });
    assert.deepEqual(normaliseSession(null), { files: [], registry: null });
});

/**
 * A directory handle's interface, and nothing more of it: a name that is not
 * there is an error on open, a write is a stream replaced on close, and every
 * entry written is counted.
 *
 * @param {(chunk: Uint8Array) => void} [onWrite]
 */
function fakeDirectory(onWrite){
    /** @type {Map<string, any>} */
    const entries = new Map();
    let writes = 0;
    /** Whether the disk refuses writes for room, and the streams aborted after. */
    const disk = { full: false, aborted: 0 };
    /** @returns {any} */
    const folder = ()=>{
        /** @type {Map<string, any>} */
        const here = new Map();
        return {
            here,
            /** @param {string} name @param {{ create?: boolean }} [options] */
            async getFileHandle(name, options){
                if (!here.has(name))
                {
                    if (!options?.create)
                    {
                        throw new Error('NotFoundError');
                    }
                    here.set(name, new Uint8Array(0));
                }
                return {
                    getFile: async()=>new Blob([here.get(name)]),
                    createWritable: async()=>{
                        let written = new Uint8Array(0);
                        return {
                            /** @param {Uint8Array} chunk */
                            // Appended at the stream's position, as the browser's does.
                            write: async chunk=>{
                                onWrite?.(chunk);
                                if (disk.full)
                                {
                                    throw new DOMException('full', 'QuotaExceededError');
                                }
                                const grown = new Uint8Array(written.length + chunk.length);
                                grown.set(written);
                                grown.set(chunk, written.length);
                                written = grown;
                            },
                            close: async()=>{
                                writes++;
                                here.set(name, written);
                            },
                            abort: async()=>{
                                disk.aborted++;
                            },
                        };
                    },
                };
            },
            /** @param {string} name @param {{ create?: boolean }} [options] */
            async getDirectoryHandle(name, options){
                if (!entries.has(name))
                {
                    if (!options?.create)
                    {
                        throw new Error('NotFoundError');
                    }
                    entries.set(name, folder());
                }
                return entries.get(name);
            },
            /** @param {string} name */
            async removeEntry(name){
                if (!here.delete(name) && !entries.delete(name))
                {
                    throw new Error('NotFoundError');
                }
            },
            async* entries(){
                for (const name of [...here.keys()])
                {
                    yield [name, await this.getFileHandle(name)];
                }
            },
        };
    };
    return { root: folder(), entries, writes: ()=>writes, disk };
}

test('a store saves a list of files, and nothing at all, as a session of them', async()=>{
    const disk = fakeDirectory();
    const store = opfsSession('shapes', async()=>disk.root);
    await store.save(/** @type {any} */ ([{ path: 'C:\\a.sav', bytes: Uint8Array.of(1) }]));
    assert.deepEqual(await store.load(), { files: [{ path: 'C:\\a.sav',
        bytes: Uint8Array.of(1) }], registry: null });
    await store.save(/** @type {any} */ (null));
    assert.deepEqual(await store.load(), { files: [], registry: null });
});

test('a file the volume keeps in pieces is saved a piece at a time and read back whole', async()=>{
    const { filesystemModule } = await import('./layers/filesystem/module.js');
    const volume = /** @type {any} */ (await filesystemModule.create({ pageFile: await testPageFile() }, await logHost()));
    const handle = volume.open('C:\\big.bin',
        { write: true, disposition: volume.Disposition.CREATE_NEW });
    // The first piece and the third written, the second never: zeros.
    volume.write(handle, new Uint8Array(PIECE_SIZE).fill(1));
    volume.seek(handle, PIECE_SIZE * 2);
    volume.write(handle, new Uint8Array([3, 3]));
    volume.close(handle);
    const files = volume.export();
    await filesystemModule.dispose();
    const owned = [...files[0].parts()];
    assert.equal(owned.length, 3, 'handed out as the store keeps it, a piece each');
    assert.notEqual(owned[0].buffer, owned[2].buffer);
    const pool = {};
    const writer = files[0].writeParts(pool);
    const first = (await writer.next()).value;
    assert.equal(first[0], 1);
    const other = files[0].writeParts(pool);
    const pending = (await other.next()).value;
    assert.notEqual(first.buffer, pending.buffer, 'still writing the first part');
    const hole = (await writer.next()).value;
    assert.equal(first.buffer, hole.buffer);
    assert.deepEqual(hole, new Uint8Array(PIECE_SIZE), 'no stale bytes in a hole');
    assert.equal(pending[0], 1);
    assert.equal(owned[0][0], 1);
    const tail = (await writer.next()).value;
    assert.equal(first.buffer, tail.buffer);
    assert.deepEqual(tail, Uint8Array.of(3, 3));
    assert.ok((await writer.next()).done);
    await other.return();
    const next = files[0].writeParts(pool);
    assert.equal((await next.next()).value.buffer, pending.buffer, 'returned on cancellation');
    await next.return();
    const disk = fakeDirectory();
    const store = opfsSession('pieces', async()=>disk.root);
    await store.save({ files, registry: null });
    const back = (await store.load()).files[0];
    assert.equal(back.path, 'C:\\big.bin');
    assert.equal(back.bytes.length, PIECE_SIZE * 2 + 2);
    assert.deepEqual([back.bytes[0], back.bytes[PIECE_SIZE - 1], back.bytes[PIECE_SIZE],
        back.bytes[PIECE_SIZE * 2 - 1], back.bytes[PIECE_SIZE * 2 + 1]], [1, 1, 0, 0, 3]);
});

/**
 * A volume with `C:\\big.pak` of a bundle, not here until fetched, whose first piece the
 * program wrote; `whole` as it reads now.
 */
async function partlyWritten(){
    const whole = new Uint8Array(3 * PIECE_SIZE + 9).map((_, at)=>(at * 11) & 0xff);
    const held = createMemoryStore({ 'big.pak': whole });
    const state = { here: false, fetches: 0, offline: false };
    const module = createFilesystemModule();
    const volume = /** @type {any} */ (await module.create({ pageFile: await testPageFile(),
        fetchBlocks: async()=>{
            state.fetches++;
            if (state.offline)
            {
                throw new Error('no connection');
            }
            state.here = true;
        },
        drives: { C: { source: { ...held,
            /** @param {string} path @param {number} at @param {number} length @param {any} put */
            readInto(path, at, length, put){
                if (!state.here)
                {
                    throw Object.assign(new Error('absent'),
                        { code: 'BLOCK_MISS', blocks: [{ index: 0 }] });
                }
                return held.readInto?.(path, at, length, put);
            } } } } }, await logHost()));
    const handle = volume.open('C:\\big.pak', { write: true });
    volume.write(handle, new Uint8Array(PIECE_SIZE).fill(3));
    volume.close(handle);
    whole.fill(3, 0, PIECE_SIZE);
    return { module, volume, whole, state };
}

test('a bundle\'s file a program wrote into is saved, packed and handed over whole, what is'
    + ' missing of the bundle fetched', async()=>{
    const { module, volume, whole, state } = await partlyWritten();
    /** @param {Uint8Array} found */
    const same = found=>assert.ok(Buffer.from(found).equals(whole));

    const [file] = volume.export();
    assert.throws(()=>file.bytes, { code: 'BLOCK_MISS' }, 'not all here');
    const writtenBuffers = new Set();
    let pieces = 0;
    const disk = fakeDirectory(chunk=>{
        if (chunk.length === PIECE_SIZE)
        {
            pieces++;
            writtenBuffers.add(chunk.buffer);
        }
    });
    const store = opfsSession('bundle', async()=>disk.root);
    await store.save({ files: [file], registry: null });
    await store.save({ files: [file], registry: null });
    assert.equal(pieces, 6);
    assert.equal(writtenBuffers.size, 1, 'one buffer reaches the stream across both saves');
    assert.equal(state.fetches, 1);
    same((await store.load()).files[0].bytes);
    state.here = false;
    same((await unpackSession(await packSession([file]))).files[0].bytes);
    state.here = false;
    const { files, buffers } = await exitVolume(volume.export());
    same(Buffer.concat(receivedVolume(files, buffers)[0].pieces.map(piece=>
        /** @type {Uint8Array} */ (piece))));
    assert.equal(state.fetches, 3);
    await module.dispose();
});

test('one file that cannot be read whole costs a save nothing else, and goes with the next',
    async()=>{
        const { module, volume, whole, state } = await partlyWritten();
        const disk = fakeDirectory();
        const store = opfsSession('offline', async()=>disk.root);
        const saved = async()=>{
            const { files, registry } = await store.load();
            return { registry, names: files.map(file=>file.path).sort(),
                big: files.find(file=>file.path === 'C:\\big.pak')?.bytes };
        };
        const write = (/** @type {string} */ path, /** @type {number} */ byte)=>{
            const handle = volume.open(path,
                { write: true, disposition: volume.Disposition.OPEN_ALWAYS });
            volume.write(handle, Uint8Array.of(byte));
            volume.close(handle);
        };
        write('C:\\save.dat', 1);
        state.offline = true;
        const named = (/** @type {any} */ e)=>e instanceof FilesUnread
            && e.files.length === 1 && e.files[0].path === 'C:\\big.pak';
        // The first save writes everything: the file has no entry, and none is made.
        await assert.rejects(store.save({ files: volume.export(), registry: { k: 1 } }), named);
        assert.deepEqual(await saved(), { registry: { k: 1 }, names: ['C:\\save.dat'],
            big: undefined });
        assert.equal(disk.entries.get('offline.files').here.size, 2, 'no empty entry');
        assert.equal(state.fetches, 1);

        // One that has an entry keeps it, in a save of changes and in one of everything.
        await store.save({ files: [...volume.export().filter((/** @type {any} */ file)=>
            file.path !== 'C:\\big.pak'), { path: 'C:\\big.pak', bytes: Uint8Array.of(5) }],
        registry: { k: 1 } });
        write('C:\\later.dat', 2);
        await assert.rejects(store.save({ files: volume.export(), registry: { k: 2 } },
            [{ kind: 'written', path: 'C:\\big.pak' }, { kind: 'written', path: 'C:\\later.dat' },
                { kind: 'registry' }]), named);
        await assert.rejects(store.save({ files: volume.export(), registry: { k: 3 } }), named);
        const kept = await saved();
        assert.deepEqual([kept.registry, kept.names, [...kept.big ?? []]], [{ k: 3 },
            ['C:\\big.pak', 'C:\\later.dat', 'C:\\save.dat'], [5]]);
        assert.equal(state.fetches, 1, 'refused a moment ago, it is not asked again');

        state.here = true;
        await store.save({ files: volume.export(), registry: { k: 3 } },
            [{ kind: 'written', path: 'C:\\big.pak' }]);
        assert.ok(Buffer.from((await saved()).big ?? []).equals(whole));
        await module.dispose();
    });

test('a session in local storage keeps what such a file was saved as last', async()=>{
    const { module, volume, state } = await partlyWritten();
    const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const items = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: (/** @type {string} */ key)=>items.get(key) ?? null,
        setItem: (/** @type {string} */ key, /** @type {string} */ text)=>items.set(key, text) } });
    try
    {
        const store = localStorageSession('local');
        await store.save({ files: [{ path: 'C:\\big.pak', bytes: Uint8Array.of(5) }],
            registry: null });
        state.offline = true;
        await assert.rejects(store.save({ files: [...volume.export(),
            { path: 'C:\\save.dat', bytes: Uint8Array.of(1) }], registry: { k: 1 } }), FilesUnread);
        const { files, registry } = await store.load();
        assert.deepEqual([registry, files.map(file=>[file.path, [...file.bytes]])],
            [{ k: 1 }, [['C:\\big.pak', [5]], ['C:\\save.dat', [1]]]]);
    }
    finally
    {
        if (was)
        {
            Object.defineProperty(globalThis, 'localStorage', was);
        }
        else
        {
            delete (/** @type {any} */ (globalThis)).localStorage;
        }
        await module.dispose();
    }
});

test('a session in the origin file system is kept a file to each file and read back', async()=>{
    const disk = fakeDirectory();
    const store = opfsSession('a game/with:odd chars', async()=>disk.root);
    assert.deepEqual(await store.load(), { files: [], registry: null },
        'nothing yet, not an error');

    const session = { files: [{ path: 'C:\\save.dat', bytes: new Uint8Array([7, 7]) },
        { path: 'C:\\Dir\\Ünïcode.cfg', bytes: new Uint8Array([1]) }],
    registry: { roots: [] } };
    await store.save(session);
    assert.deepEqual([...disk.entries.keys()], ['a_game_with_odd_chars.files'], 'a safe name');
    assert.equal(disk.entries.get('a_game_with_odd_chars.files').here.size, 3,
        'two files and the registry');
    const back = await store.load();
    assert.deepEqual(back.registry, { roots: [] });
    assert.deepEqual(back.files.map(file=>[file.path, [...file.bytes]]).sort(),
        [['C:\\Dir\\Ünïcode.cfg', [1]], ['C:\\save.dat', [7, 7]]]);
});

test('a session read back whole reads each file\'s bytes once, never the entry whole', async()=>{
    // Read whole and then cut from its head, an entry was held twice: the
    // whole read and the copy of its bytes.
    const disk = fakeDirectory();
    const store = opfsSession('game', async()=>disk.root);
    const big = new Uint8Array(1 << 20).fill(5);
    await store.save({ files: [{ path: 'C:\\level.sav', bytes: big }], registry: null });
    const read = Blob.prototype.arrayBuffer;
    /** @type {number[]} */
    const lengths = [];
    Blob.prototype.arrayBuffer = function(){
        lengths.push(this.size);
        return read.call(this);
    };
    try
    {
        const back = await opfsSession('game', async()=>disk.root).load();
        assert.equal(back.files[0].bytes.byteLength, big.length);
        assert.equal(back.files[0].bytes.buffer.byteLength, big.length, 'a buffer of its own');
    }
    finally
    {
        Blob.prototype.arrayBuffer = read;
    }
    assert.ok(Math.max(...lengths) <= big.length, `reads of ${lengths.join(', ')} bytes`);
});

test('a save the disk refuses for room fails, its stream aborted, and the last save stays',
    async()=>{
        const disk = fakeDirectory();
        const store = opfsSession('game', async()=>disk.root);
        await store.save({ files: [{ path: 'C:\\save.dat', bytes: new Uint8Array([1]) }],
            registry: null });
        disk.disk.full = true;
        await assert.rejects(store.save({ files: [{ path: 'C:\\save.dat',
            bytes: new Uint8Array([2]) }], registry: null }), { name: 'QuotaExceededError' });
        assert.equal(disk.disk.aborted, 1, 'the stream let go of, its copy with it');
        disk.disk.full = false;
        const back = await opfsSession('game', async()=>disk.root).load();
        assert.deepEqual(back.files.map(file=>[...file.bytes]), [[1]]);
        await store.save({ files: [{ path: 'C:\\save.dat', bytes: new Uint8Array([3]) }],
            registry: null });
        assert.deepEqual((await store.load()).files.map(file=>[...file.bytes]), [[3]],
            'the room back, the next save is written');
    });

test('a session cleared is gone whole, saved games and registry, and a clear of none is no error',
    async()=>{
        const disk = fakeDirectory();
        const store = opfsSession('game', async()=>disk.root);
        await store.save({ files: [{ path: 'C:\\save.dat', bytes: new Uint8Array([7]) }],
            registry: { roots: [] } });
        await store.clear();
        assert.deepEqual([...disk.entries.keys()], [], 'nothing of it left');
        assert.deepEqual(await opfsSession('game', async()=>disk.root).load(),
            { files: [], registry: null });
        await store.clear();
    });

test("a session read while another holder saves into it passes over a save's swap file",
    async()=>{
        // A process the run started reads the session while its parent saves:
        // the parent's open stream keeps a swap file beside the entry, listed
        // and gone by the time it is read, and it is not one of the session's
        // files either way. Read, its absence stopped the run.
        const disk = fakeDirectory();
        const store = opfsSession('game', async()=>disk.root);
        await store.save({ files: [{ path: 'C:\\a.cfg', bytes: new Uint8Array([5]) }],
            registry: null });
        const folder = disk.entries.get('game.files');
        const [entry] = [...folder.here.keys()];
        folder.here.set(`${entry}.crswap`, folder.here.get(entry));
        const listed = folder.entries.bind(folder);
        folder.entries = async function* (){
            for await (const [name, handle] of listed())
            {
                yield [name, name.endsWith('.crswap')
                    ? { getFile: async()=>{
                        throw new DOMException('gone', 'NotFoundError');
                    } }
                    : handle];
            }
        };
        const other = opfsSession('game', async()=>disk.root);
        assert.deepEqual((await other.load()).files.map(file=>file.path), ['C:\\a.cfg']);
        assert.deepEqual((await other.list()).map(file=>file.path), ['C:\\a.cfg']);
    });

test('a save cut short anywhere leaves each file as it was or as it is to be, and the next is'
    + ' whole', async()=>{
    const session = (/** @type {number} */ value)=>({ registry: { value },
        files: ['a', 'b'].map(name=>({ path: `C:\\${name}.sav`,
            bytes: new Uint8Array(4000).fill(value) })) });
    let last = Infinity;
    let steps = 0;
    let cut = 0;
    for (let at = 0; ; at++)
    {
        last = Infinity;
        const disk = fakeOpfs({ step(){
            if (++steps > last)
            {
                throw new Error('the thread is gone');
            }
        } });
        const open = async()=>disk.root;
        await opfsSession('game', open).save(session(1));
        const run = opfsSession('game', open);
        await run.load();
        steps = 0;
        last = at;
        const done = await run.save(session(2), ['a', 'b'].map(name=>
            ({ kind: 'written', path: `C:\\${name}.sav` })).concat(/** @type {any} */ (
            { kind: 'registry' }))).then(()=>true, ()=>false);
        last = Infinity;
        const back = await opfsSession('game', open).load();
        assert.equal(back.files.length, 2);
        for (const { path, bytes: kept } of [...back.files,
            { path: 'registry', bytes: new Uint8Array([back.registry.value]) }])
        {
            assert.ok(kept[0] === 1 || kept[0] === 2, path);
            assert.ok(kept.every(byte=>byte === kept[0]), `${path} is half of each at ${at}`);
        }
        await opfsSession('game', open).save(session(3));
        assert.ok((await opfsSession('game', open).load()).files.every(file=>file.bytes[9] === 3));
        if (done)
        {
            break;
        }
        cut++;
    }
    assert.ok(cut > 12, `${cut} places it was cut at`);
});

test('a registry and links as they were saved last are not written again, and what a store wrote'
    + ' is counted', async()=>{
    /** @type {string[]} */
    const steps = [];
    const disk = fakeOpfs({ step: what=>steps.push(what) });
    const store = opfsSession('game', async()=>disk.root);
    const big = { path: 'C:\\world.pkg', bytes: new Uint8Array(5000) };
    const small = { path: 'C:\\a.cfg', bytes: new Uint8Array(10) };
    const session = { registry: { a: 1 }, files: [big, small] };
    await store.save(session);
    const before = steps.length;
    await store.save(session, [{ kind: 'registry' }]);
    assert.equal(steps.length, before, 'the same registry is on the disk');
    await store.save({ ...session, registry: { a: 2 } }, [{ kind: 'registry' }]);
    assert.ok(steps.slice(before).includes('move'));
    await store.save(session, [{ kind: 'written', path: big.path }]);
    await store.save(session, [{ kind: 'written', path: big.path }]);
    const { bytes: written, most, ...counts } = store.figures();
    assert.deepEqual(counts, { saves: 5, files: 6, same: 1 });
    assert.ok(written > 15_010 && written < 15_300, `${written}`);
    assert.deepEqual([most[0].path, most[0].times], [big.path, 3]);
    assert.equal(most[0].bytes, 15_000);
});

test('a save after the first writes only what changed, and drops what was removed', async()=>{
    const disk = fakeDirectory();
    const store = opfsSession('game', async()=>disk.root);
    const big = { path: 'C:\\big.save', bytes: bytes(1 << 20, 3) };
    const config = { path: 'C:\\config.cfg', bytes: new Uint8Array([1]) };
    await store.save({ files: [big, config], registry: { a: 1 } }, [{ kind: 'written',
        path: config.path }]);
    assert.equal(disk.writes(), 3, 'the first save of a run writes everything');

    const config2 = { path: config.path, bytes: new Uint8Array([2]) };
    await store.save({ files: [big, config2], registry: { a: 1 } },
        [{ kind: 'written', path: config.path }]);
    assert.equal(disk.writes(), 4, 'the next writes the one file that changed');

    await store.save({ files: [config2], registry: { a: 2 } },
        [{ kind: 'removed', path: big.path }, { kind: 'registry' }]);
    assert.equal(disk.writes(), 5, 'a removal writes nothing; the registry is one entry');
    const back = await store.load();
    assert.deepEqual(back.files.map(file=>[file.path, [...file.bytes]]),
        [[config.path, [2]]]);
    assert.deepEqual(back.registry, { a: 2 });
});

test('a file\'s record changed alone writes the links entry, not the file', async()=>{
    const disk = fakeDirectory();
    const store = opfsSession('game', async()=>disk.root);
    const config = { path: 'C:\\config.cfg', bytes: new Uint8Array([1]) };
    await store.save({ files: [config], registry: null });
    const before = disk.writes();
    const links = [{ owner: config.path, names: [], attributes: 0x21 }];
    await store.save({ files: [config], registry: null, links },
        [{ kind: 'named', path: config.path }]);
    assert.equal(disk.writes() - before, 1, 'the links entry alone');
    const back = await store.load();
    assert.deepEqual(back.files.map(file=>file.path), [config.path], 'the file still there');
    assert.deepEqual(back.links, links);
});

test('a run that read its session back saves only what changed at its first save', async()=>{
    const disk = fakeDirectory();
    const big = { path: 'C:\\big.save', bytes: bytes(1 << 20, 3) };
    const config = { path: 'C:\\config.cfg', bytes: new Uint8Array([1]) };
    await opfsSession('game', async()=>disk.root)
        .save({ files: [big, config], registry: { a: 1 } });
    const before = disk.writes();

    const next = opfsSession('game', async()=>disk.root);
    await next.load();
    const config2 = { path: config.path, bytes: new Uint8Array([2]) };
    const edit = { path: 'C:\\laid-over.ini', bytes: new Uint8Array([7]) };
    await next.save({ files: [big, config2, edit], registry: { a: 1 } },
        [{ kind: 'written', path: config.path }]);
    assert.equal(disk.writes() - before, 3,
        'the file changed, the file the folder had no entry for, and the registry');
    const back = await opfsSession('game', async()=>disk.root).load();
    assert.deepEqual(back.files.map(file=>[file.path, file.bytes.length]).sort(),
        [[big.path, 1 << 20], [config.path, 1], [edit.path, 1]]);
    assert.equal(back.files.find(file=>file.path === config.path)?.bytes[0], 2);
});

test('a session left as one packed file is read, and gone after the first save', async()=>{
    const disk = fakeDirectory();
    const old = await packSession({ files: [{ path: 'C:\\old.sav', bytes: new Uint8Array([9]) }],
        registry: { r: 1 } });
    const handle = await disk.root.getFileHandle('game.session', { create: true });
    const stream = await handle.createWritable();
    await stream.write(old);
    await stream.close();
    const store = opfsSession('game', async()=>disk.root);
    const loaded = await store.load();
    assert.deepEqual(loaded.files.map(file=>file.path), ['C:\\old.sav']);
    await store.save(loaded, [{ kind: 'registry' }]);
    assert.equal(disk.root.here.has('game.session'), false, 'the packed file is gone');
    const back = await store.load();
    assert.deepEqual(back.files.map(file=>[file.path, [...file.bytes]]), [['C:\\old.sav', [9]]]);
    assert.deepEqual(back.registry, { r: 1 });
});

test('a session is edited while no machine holds it: listed, read, written, removed', async()=>{
    // The launcher's file editor, before a run: a setting the game saved, taken away
    // so it asks again, and a file put where the game will find it.
    const disk = fakeDirectory();
    const old = await packSession({ files: [{ path: 'C:\\Profile\\Options.ini',
        bytes: new Uint8Array([1, 2, 3]) }], registry: { r: 1 } });
    const handle = await disk.root.getFileHandle('game.session', { create: true });
    const stream = await handle.createWritable();
    await stream.write(old);
    await stream.close();
    const store = opfsSession('game', async()=>disk.root);
    assert.deepEqual(await store.list(), [{ path: 'C:\\Profile\\Options.ini', size: 3 }],
        'a session in the one-file form is listed too');
    await store.write('C:\\App\\added.txt', new Uint8Array([7]));
    assert.equal(disk.root.here.has('game.session'), false, 'moved into the folder by an edit');
    assert.deepEqual((await store.list()).map(file=>[file.path, file.size]).sort(),
        [['C:\\App\\added.txt', 1], ['C:\\Profile\\Options.ini', 3]]);
    assert.deepEqual([...await store.read('C:\\Profile\\Options.ini') ?? []], [1, 2, 3]);
    await store.remove('C:\\Profile\\Options.ini');
    assert.equal(await store.read('C:\\Profile\\Options.ini'), null);
    const loaded = await store.load();
    assert.deepEqual(loaded.files.map(file=>file.path), ['C:\\App\\added.txt']);
    assert.deepEqual(loaded.registry, { r: 1 }, 'the registry kept through the move');
});

test('a session is compressed, and as one stream', async()=>{
    // Saves and configuration are exactly the kind of data that compresses, and
    // a session travels whole -- so it is one stream rather than the blocks a
    // bundle needs, which would only cost ratio here.
    const packed = await packSession([{ path: 'C:\\big.sav', bytes: bytes(64 * 1024, 0x7a) }]);
    assert.ok(packed.length < 2000, `64 KiB of one byte packed to ${packed.length}`);
});

test('an empty session is empty, not an error', async()=>{
    assert.deepEqual(await unpackSession(new Uint8Array(0)), { files: [], registry: null });
    assert.deepEqual(await unpackSession(await packSession([])), { files: [], registry: null });
});

test('something that is not a session says so', async()=>{
    const { deflateRawSync } = await import('node:zlib');
    const nonsense = new Uint8Array(deflateRawSync(Buffer.from('hello there')));
    await assert.rejects(()=>unpackSession(nonsense), /not a packed session/);
});

test('a path with characters outside ASCII comes back intact', async()=>{
    // A save named by the user is named in whatever language they use, and the
    // frame counts bytes rather than characters.
    const files = [{ path: 'C:\\Сохранения\\игра.sav', bytes: new Uint8Array([9]) }];
    const back = await unpackSession(await packSession(files));
    assert.equal(back.files[0].path, files[0].path);
});

test('storage takes a provider, a bare function, or nothing', async()=>{
    const nothing = resolveStorage(null, 'x');
    assert.deepEqual(await nothing.load(), { files: [], registry: null });
    assert.equal(nothing.save, null, 'nothing in means nothing out');

    const loader = resolveStorage(async()=>[{ path: 'C:\\a', bytes: new Uint8Array([1]) }], 'x');
    assert.equal((await loader.load()).files.length, 1, 'a bare list is taken as the files');
    assert.equal(loader.save, null, 'a function that only loads does not save');

    /** @type {any[][]} */
    const saved = [];
    const provider = resolveStorage({
        load: async()=>[{ path: 'C:\\b', bytes: new Uint8Array([2]) }],
        /** @param {any[]} files @param {any[]} changes */
        save: (files, changes)=>saved.push([files, changes]),
    }, 'x');

    assert.equal((await provider.load())[0].path, 'C:\\b');
    provider.save?.({ files: [{ path: 'C:\\b', bytes: new Uint8Array(0) }], registry: null },
        [{ path: 'C:\\b', kind: 'written' }]);
    assert.equal(saved.length, 1);
    assert.equal(saved[0][1][0].kind, 'written');
});

test('the local option says plainly where it does not work', async()=>{
    const local = resolveStorage('local', 'game');

    // There is no localStorage in a worker, which is where the engine runs. A
    // caller reaching for the convenient option deserves to be told why rather
    // than to find an empty session.
    if (!globalThis.localStorage)
    {
        await assert.rejects(()=>local.load(), /does not exist here/);
    }
});

test('a burst of changes is saved once, after it settles, and never two at a time', async()=>{
    /** @type {(() => void)[]} */
    const timers = [];
    /** @type {{ resolve: (value?: unknown) => void }[]} */
    const stores = [];
    /** @type {{ files: number, changes: number }[]} */
    const saved = [];
    let version = 0;
    const saver = coalescedSaver({
        snapshot: ()=>({
            files: Array.from({ length: ++version }, ()=>({ path: 'f', bytes: new Uint8Array(0) })),
            registry: null,
        }),
        persist: (session, changes)=>new Promise(resolve=>{
            saved.push({ files: session.files.length, changes: changes.length });
            stores.push({ resolve });
        }),
        schedule: fn=>timers.push(fn),
    });

    saver.note([{ kind: 'written', path: 'f' }]);
    saver.note([{ kind: 'written', path: 'f' }]);
    saver.note([{ kind: 'registry' }]);
    assert.equal(timers.length, 1, 'one wait for the burst to settle');
    assert.equal(saved.length, 0, 'nothing saved before it does');

    timers.shift()?.();
    assert.deepEqual(saved, [{ files: 1, changes: 2 }],
        'one save carrying every change, a file written twice named once');

    // Changes that arrive while the store is busy wait for it, then go as one.
    saver.note([{ kind: 'written', path: 'g' }]);
    saver.note([{ kind: 'written', path: 'g' }]);
    assert.equal(timers.length, 0, 'no wait is set while a save is under way');
    stores.shift()?.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(timers.length, 1, 'the next save waits its turn once the first is done');
    timers.shift()?.();
    assert.deepEqual(saved.at(-1), { files: 2, changes: 1 }, 'the snapshot is taken at save time');
    assert.equal(saver.pending, 0);

    // A flush saves what is pending now, without the wait.
    stores.shift()?.resolve();
    await Promise.resolve();
    await Promise.resolve();
    saver.note([{ kind: 'registry' }]);
    const flushed = saver.flush();
    assert.equal(saved.length, 3, 'saved at once, without the wait');
    assert.equal(saved.at(-1)?.changes, 1);
    stores.shift()?.resolve();
    await flushed;
});

test('a program that never stops writing gets a save no more than a tenth of the time', async()=>{
    /** @type {number[]} */
    const waits = [];
    /** @type {(() => void)[]} */
    const timers = [];
    let now = 0;
    /** @type {(() => void) | null} */
    let finish = null;
    const saver = coalescedSaver({
        snapshot: ()=>({ files: [], registry: null }),
        persist: ()=>new Promise(resolve=>{
            finish = ()=>{
                now += 400;
                resolve(undefined);
            };
        }),
        schedule: (fn, ms)=>{
            waits.push(ms);
            timers.push(fn);
        },
        clock: ()=>now,
    });
    saver.note([{ kind: 'registry' }]);
    timers.shift()?.();
    saver.note([{ kind: 'registry' }]);
    /** @type {() => void} */ (/** @type {unknown} */ (finish))();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(waits, [250, 3600], 'a save of 400 ms waits nine times that before the next');
});

test('a save names each file once, by its last change, however many turns noted it', async()=>{
    // The filesystem collapses a file's writes only within one turn of the
    // machine; a save written over several turns arrives as several notes, and
    // the store puts every file it is told of whole.
    /** @type {(() => void)[]} */
    const timers = [];
    /** @type {any[][]} */
    const saved = [];
    const saver = coalescedSaver({
        snapshot: ()=>({ files: [], registry: null }),
        persist: (session, changes)=>saved.push(changes),
        schedule: fn=>timers.push(fn),
    });
    saver.note([{ kind: 'written', path: 'a' }]);
    saver.note([{ kind: 'registry' }, { kind: 'written', path: 'b' }]);
    saver.note([{ kind: 'removed', path: 'a' }, { kind: 'registry' }]);
    saver.note([{ kind: 'written', path: 'b' }]);
    assert.equal(saver.pending, 3);
    timers.shift()?.();
    await Promise.resolve();
    assert.deepEqual(saved, [[{ kind: 'removed', path: 'a' }, { kind: 'registry' },
        { kind: 'written', path: 'b' }]]);
});

test('a file numbered or given attributes after a write is still to be written', async()=>{
    // A program that writes a file and asks about it at once: the number the answer gives
    // the file is a later change than the write, and says no bytes changed.
    /** @type {(() => void)[]} */
    const timers = [];
    /** @type {any[][]} */
    const saved = [];
    const saver = coalescedSaver({
        snapshot: ()=>({ files: [], registry: null }),
        persist: (session, changes)=>saved.push(changes),
        schedule: fn=>timers.push(fn),
    });
    saver.note([{ kind: 'written', path: 'a' }, { kind: 'named', path: 'b' }]);
    saver.note([{ kind: 'named', path: 'a' }, { kind: 'written', path: 'b' }]);
    timers.shift()?.();
    await Promise.resolve();
    assert.deepEqual(saved, [[{ kind: 'written', path: 'a' }, { kind: 'written', path: 'b' }]]);
});

test('the origin\'s storage is asked to be kept once, and a refusal keeps the session working',
    async()=>{
        // Best-effort storage is cleared whole when the disk runs low, saved
        // games with it: the store asks the browser to keep it, once.
        const disk = fakeDirectory();
        const was = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        let asked = 0;
        let grant = true;
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
            storage: { getDirectory: async()=>disk.root, persist: async()=>{
                asked++;
                return grant;
            } } } });
        try
        {
            const store = opfsSession('game');
            assert.equal(await store.persisted(), null, 'not asked before the store is opened');
            await store.save({ files: [{ path: 'save.dat', bytes: Uint8Array.of(1) }],
                registry: null });
            await store.save({ files: [{ path: 'save.dat', bytes: Uint8Array.of(2) }],
                registry: null });
            assert.equal(asked, 1);
            assert.equal(await store.persisted(), true);
            grant = false;
            const refused = opfsSession('other');
            await refused.save({ files: [{ path: 'a', bytes: Uint8Array.of(3) }], registry: null });
            assert.equal(await refused.persisted(), false);
            assert.deepEqual([...(await refused.read('a')) ?? []], [3], 'kept all the same');
        }
        finally
        {
            if (was)
            {
                Object.defineProperty(globalThis, 'navigator', was);
            }
            else
            {
                delete (/** @type {any} */ (globalThis)).navigator;
            }
        }
    });

test('a file the volume keeps on its page file is saved a piece at a time, holes as zeroes',
    async()=>{
        const disk = fakeDirectory();
        const store = opfsSession('game', async()=>disk.root);
        /** @type {number[]} */
        const asked = [];
        const size = 2 * PIECE_SIZE + 3;
        const paged = {
            owner: {},
            /** @param {number} index */
            piece: index=>{
                asked.push(index);
                return index === 1 ? undefined
                    : new Uint8Array(Math.min(PIECE_SIZE, size - index * PIECE_SIZE))
                        .fill(index + 1);
            },
            read: ()=>{
                throw new Error('read whole');
            },
            release: ()=>{},
        };
        const contents = { size, flat: null, pieces: [], paged };
        const file = { path: 'C:\\big.pak', parts: ()=>piecesOf(contents) };
        const madeWhole = ()=>{
            throw new Error('made whole');
        };
        Object.defineProperty(file, 'bytes', { get: madeWhole });
        assert.deepEqual(asked, [], 'nothing read before the writer reaches it');
        const files = /** @type {any[]} */ ([file]);
        await store.save({ files, registry: null });
        assert.deepEqual(asked, [0, 1, 2]);
        const back = await store.load();
        const read = back.files[0].bytes;
        assert.equal(read.length, size);
        assert.deepEqual([read[0], read[PIECE_SIZE], read[2 * PIECE_SIZE + 2]], [1, 0, 3]);
    });

test('a session loaded lazily names its files and reads each when asked', async()=>{
    const disk = fakeDirectory();
    const store = opfsSession('game', async()=>disk.root);
    await store.save({ files: [{ path: 'C:\\save.dat', bytes: new Uint8Array([7, 8]) }],
        registry: { roots: [1] } });
    const loaded = /** @type {any} */ (await store.load({ lazy: true }));
    assert.deepEqual(loaded.registry, { roots: [1] });
    assert.deepEqual(loaded.files.map((/** @type {any} */ file)=>[file.path, file.size]),
        [['C:\\save.dat', 2]]);
    assert.equal(loaded.files[0].bytes, undefined, 'nothing read up front');
    assert.deepEqual([...await loaded.files[0].read()], [7, 8]);
});

test('a file loaded lazily is read a range at a time, and one handed back is kept as it is,'
    + ' never read nor written again', async()=>{
    const disk = fakeDirectory();
    const big = { path: 'C:\\Data\\setup.cab',
        bytes: new Uint8Array(3 << 20).map((unused, at)=>(at * 7 + (at >>> 20)) & 0xff) };
    const save = { path: 'C:\\save.dat', bytes: new Uint8Array([1]) };
    await opfsSession('game', async()=>disk.root).save({ files: [big, save], registry: null });

    const store = opfsSession('game', async()=>disk.root);
    const loaded = /** @type {any} */ (await store.load({ lazy: true }));
    const cab = loaded.files.find((/** @type {any} */ file)=>file.path === big.path);
    const middle = (1 << 20) - 2;
    assert.deepEqual(await cab.read(middle, 4), big.bytes.subarray(middle, middle + 4),
        'a range across a megabyte');
    const read = cab.read;
    let reads = 0;
    cab.read = (/** @type {any[]} */ ...args)=>{
        reads++;
        return read(...args);
    };

    // A session laid under the volume hands back every file the program left
    // alone as the store handed it: the first save writes the one it changed.
    const before = disk.writes();
    const save2 = { path: save.path, bytes: new Uint8Array([2]) };
    await store.save({ files: [cab, save2], registry: null },
        [{ kind: 'written', path: save.path }]);
    assert.equal(disk.writes() - before, 1, 'the file written, nothing of the one handed back');
    // A save that names no path writes everything it was handed - but not a
    // file the folder holds already as it handed it out.
    await store.save({ files: [cab, save2], registry: null });
    assert.equal(disk.writes() - before, 2, 'the save written whole writes the one file again');
    assert.equal(reads, 0, 'the file handed back was never read');
    const back = await opfsSession('game', async()=>disk.root).load();
    assert.deepEqual(back.files.map(file=>[file.path, file.bytes.length]).sort(),
        [[big.path, 3 << 20], [save.path, 1]], 'and the folder still holds it');
});
