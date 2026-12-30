/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An image's file read by offset where it lies on the volume (`openImageFile`): its
 * headers, imports, exports and layout come from reads of a page or so, never one of
 * the whole file, and what is read is what the whole file holds - a self-extractor's
 * archive past the image included.
 */

import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProgramImage } from './system-host.js';
import { decoderFor, films, played } from '../../test/fixtures/films/films.js';
import {
    localProgramFile, openFilm, openImageFile, programFile, readWholeFile,
} from './libraries.js';
import { borrowImage, CapturedProgram, LibraryImage, readImageNow } from './image-resources.js';
import { testPageFile } from './page-file.fixture.js';
import { createMemoryStore } from '../layers/filesystem/internal/memory-store.fixture.js';
import { createFilesystemModule } from '../layers/filesystem/module.js';
import { logHost } from '../layers/log/testing.fixture.js';
import { buildImage, mapImage } from '../layers/loader/internal/image.js';
import { portOver } from '../layers/memory/pointers.fixture.js';
import { imageKind, parsePe, readExports, readImports } from '../layers/loader/internal/pe.js';
import { syntheticImage } from '../layers/loader/internal/synthetic-image.fixture.js';
import { buildExe } from '../../../../tools/fixtures/make-pe.mjs';
import { liesIn } from '../system/buffer-now.js';

/** What lies past the image in the file: a self-extractor's archive, 8 MiB. */
const ARCHIVE = 8 << 20;

/**
 * A filesystem holding `file` at C:\App\big.exe whose reads are counted by length.
 *
 * @param {Uint8Array} file
 */
async function volumeWith(file){
    const filesystem = await createFilesystemModule().create({ pageFile: await testPageFile(),
        drives: { C: { source: createMemoryStore({ 'App\\big.exe': file }) } } },
    await logHost());
    /** @type {number[]} */
    const reads = [];
    const { read, readInto } = filesystem;
    filesystem.read = (/** @type {any} */ handle, /** @type {number} */ length)=>{
        reads.push(length);
        return read(handle, length);
    };
    /** @param {any} handle @param {number} length @param {any} put */
    filesystem.readInto = (handle, length, put)=>{
        reads.push(length);
        return readInto(handle, length, put);
    };
    return { filesystem, reads };
}

/** @type {[string, Uint8Array][]} */
const IMAGES = [['synthetic', syntheticImage(4).file], ['with imports and exports',
    new Uint8Array(buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0xc3] }))]];
for (const [label, image] of IMAGES)
{
    test(`an image's file is read by offset where it lies, never whole: ${label}`, async()=>{
        const file = new Uint8Array(image.length + ARCHIVE);
        file.set(image);
        file.fill(0x5a, image.length);
        const { filesystem, reads } = await volumeWith(file);
        const opened = await openImageFile(filesystem, null, 'C:\\App\\big.exe');
        assert.ok(opened);
        assert.deepEqual(reads, [], 'opening a local image did not scan its archive');
        assert.equal(opened.bytes.length, file.length);
        assert.equal(opened.lies, null, 'no bundle holds it');
        assert.deepEqual(imageKind(opened.bytes), imageKind(file));
        const pe = parsePe(opened.bytes, { wide: true });
        assert.deepEqual(pe, parsePe(file, { wide: true }));
        assert.deepEqual(readImports(opened.bytes, pe), readImports(file, pe));
        assert.deepEqual(readExports(opened.bytes, pe), readExports(file, pe));
        assert.deepEqual(mapImage(opened.bytes, pe.imageBase, { wide: true }).bytes,
            mapImage(file, pe.imageBase, { wide: true }).bytes);
        assert.deepEqual([...opened.bytes.at(file.length - 4, 8)], [0x5a, 0x5a, 0x5a, 0x5a],
            'the archive past the image read from the file, short at its end');
        assert.ok(reads.length > 0);
        assert.ok(Math.max(...reads) <= 512 * 1024,
            `no read of the whole file: the longest ${Math.max(...reads)} of ${file.length}`);
    });
}

/** @param {() => Promise<void>} load */
async function allocationsDuring(load){
    const bytes = globalThis.Uint8Array;
    const buffer = globalThis.ArrayBuffer;
    /** @type {number[]} */
    const allocations = [];
    globalThis.Uint8Array = new Proxy(bytes, {
        construct(target, args){
            const result = Reflect.construct(target, args);
            if (result.buffer !== args[0])
            {
                allocations.push(result.byteLength);
            }
            return result;
        },
    });
    bytes.prototype.constructor = globalThis.Uint8Array;
    globalThis.ArrayBuffer = new Proxy(buffer, {
        construct(target, args){
            const result = Reflect.construct(target, args);
            allocations.push(result.byteLength);
            return result;
        },
    });
    try
    {
        await load();
        return allocations;
    }
    finally
    {
        bytes.prototype.constructor = bytes;
        globalThis.Uint8Array = bytes;
        globalThis.ArrayBuffer = buffer;
    }
}

test('a trailing archive cannot become a host allocation through a loader helper', async()=>{
    const image = IMAGES[1][1];
    const file = new Uint8Array(image.length + ARCHIVE);
    file.set(image);
    const { filesystem } = await volumeWith(file);
    const pe = parsePe(image);
    const region = new Uint8Array(pe.sizeOfImage);
    const guest = portOver(region, {}, 4, pe.imageBase);
    const allocations = await allocationsDuring(async()=>{
        const opened = await openImageFile(filesystem, null, 'C:\\App\\big.exe');
        assert.ok(opened);
        const mapped = buildImage(opened.bytes, {
            resolveImport: ()=>0x7000,
            place: (/** @type {number} */ base)=>({ guest, at: base, sourced: false }),
        });
        assert.ok(mapped.unbound.length);
        assert.equal(mapped.bytes, undefined);
        assert.deepEqual(mapped.unresolved, []);
    });
    assert.ok(allocations.length, 'the probe observed the small reads');
    assert.ok(Math.max(...allocations) < ARCHIVE, 'no allocation as large as the archive');
});

/** A bundle's block, as `bundleFile` lays its file out. */
const BLOCK = 0x1000;

/**
 * A bundle's file at C:\App\lib.dll whose blocks of `BLOCK` bytes are not here until
 * fetched: a read of one missing throws the miss a bundle's does (`BLOCK_MISS`).
 *
 * @param {Uint8Array} file @param {Set<number>} here  the blocks fetched
 */
function bundleFile(file, here){
    const blocksOf = (/** @type {number} */ offset, /** @type {number} */ length)=>
        Array.from({ length: Math.ceil((offset + length) / BLOCK) - Math.floor(offset / BLOCK) },
            (_, k)=>Math.floor(offset / BLOCK) + k).filter(index=>!here.has(index))
            .map(index=>({ index, offset: index * BLOCK, packed: BLOCK }));
    /** @param {number} offset @param {number} length @param {(bytes: Uint8Array, at: number) => void} put */
    const readInto = (offset, length, put)=>{
        const end = Math.min(file.length, offset + length);
        const missing = blocksOf(offset, end - offset);
        if (missing.length > 0)
        {
            throw Object.assign(new Error('not resident'), { code: 'BLOCK_MISS', blocks: missing });
        }
        put(file.subarray(offset, end), 0);
        return end - offset;
    };
    return {
        list: ()=>[{ path: 'App', directory: true, size: 0 },
            { path: 'App\\lib.dll', directory: false, size: file.length }],
        stat: (/** @type {string} */ path)=>(/lib\.dll$/i.test(path)
            ? { directory: false, size: file.length } : { directory: true, size: 0 }),
        readInto: (/** @type {string} */ _path, /** @type {number} */ offset,
            /** @type {number} */ length, /** @type {any} */ put)=>readInto(offset, length, put),
        read(/** @type {string} */ _path, /** @type {number} */ offset, /** @type {number} */ length){
            const out = new Uint8Array(Math.max(0, Math.min(length, file.length - offset)));
            readInto(offset, length, (bytes, at)=>out.set(bytes, at));
            return out;
        },
        placeOf: ()=>({ space: 'blocks/', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
            size: file.length, missing: blocksOf(0, file.length) }),
    };
}

// Where the bundle's fetch runs on another thread (a process in a worker, `fetchNow`), an
// image is mapped from where it lies with no block fetched ahead (decisions.md A297): a read
// of its file waits for the blocks it misses, those alone. On the bundle's own thread every
// block is fetched first: a host call there cannot wait for a fetch its event loop runs.
test('an image\'s file whose bundle is fetched on another thread is read as it is touched,'
    + ' nothing fetched ahead', async()=>{
    const { file } = syntheticImage(4);
    /** @type {Set<number>} */
    const here = new Set();
    const filesystem = await createFilesystemModule().create({ pageFile: await testPageFile(),
        drives: { C: { source: bundleFile(file, here) } } }, await logHost());
    /** @type {number[][]} */
    const waited = [];
    /** @type {number[][]} */
    const ahead = [];
    /** @param {{ index: number }[]} needed */
    const fetch = needed=>{
        for (const { index } of needed)
        {
            here.add(index);
        }
    };
    const across = {
        fetch: async(/** @type {{ index: number }[]} */ needed)=>{
            ahead.push(needed.map(block=>block.index));
            fetch(needed);
        },
        fetchNow: (/** @type {{ index: number }[]} */ needed)=>{
            waited.push(needed.map(block=>block.index));
            fetch(needed);
        },
    };
    const opened = await openImageFile(filesystem, across, 'C:\\App\\lib.dll');
    assert.ok(opened);
    assert.deepEqual(opened.lies, { space: 'blocks/', prefix: 'f/', firstBlock: 0,
        blockSize: BLOCK, size: file.length }, 'mapped where it lies');
    assert.deepEqual(ahead, [], 'nothing fetched ahead');
    assert.deepEqual([...opened.bytes.at(0x10, 0x20)], [...file.subarray(0x10, 0x30)]);
    assert.deepEqual(waited, [[0]], 'the block it read waited for, alone');
    assert.deepEqual(parsePe(opened.bytes, { wide: true }), parsePe(file, { wide: true }));

    here.clear();
    const own = { fetch: across.fetch };
    const local = await openImageFile(filesystem, own, 'C:\\App\\lib.dll');
    assert.ok(local?.lies, 'mapped where it lies');
    assert.deepEqual(ahead, [Array.from({ length: Math.ceil(file.length / BLOCK) }, (_, k)=>k)],
        'on the bundle\'s own thread, every block first');
});

test('whole reads use borrowed pieces directly, including split reads and short tails', async()=>{
    const file = Uint8Array.from({ length: 19 }, (_, i)=>i + 1);
    let at = 0;
    let closed = false;
    const filesystem = {
        open: ()=>0,
        size: ()=>file.length + 2,
        close: ()=>{ closed = true; },
        read: ()=>assert.fail('an intermediate file chunk was allocated'),
        /** @param {number} _handle @param {number} length
         * @param {(bytes: Uint8Array, offset: number) => void} put */
        readInto(_handle, length, put){
            const n = Math.min(file.length - at, length);
            const first = Math.min(n, 2);
            put(file.subarray(at, at + first), 0);
            put(file.subarray(at + first, at + n), first);
            at += n;
            return n;
        },
    };
    const read = await readWholeFile(filesystem, null, 'game.exe', 6);
    assert.deepEqual(read, file);
    assert.ok(closed);
    file[0] = 45;
    assert.equal(read?.[0], 1, 'the result owns its bytes');
});

test('a volume without a stable cache place still fetches only requested ranges', async()=>{
    const { file } = syntheticImage(4);
    const here = new Set();
    const source = { ...bundleFile(file, here), placeOf: ()=>null };
    const filesystem = await createFilesystemModule().create({ pageFile: await testPageFile(),
        drives: { C: { source } } }, await logHost());
    const blocks = {
        fetch: async()=>assert.fail('the file was prefetched'),
        fetchNow: (/** @type {{ index: number }[]} */ needed)=>{
            for (const item of needed)
            {
                here.add(item.index);
            }
        },
    };
    const opened = await openImageFile(filesystem, blocks, 'C:\\App\\lib.dll');
    assert.ok(opened);
    assert.equal(here.size, 0);
    assert.deepEqual(opened.bytes.at(16, 8), file.subarray(16, 24));
    assert.deepEqual([...here], [0]);
});

test('a volume returning short ranges still fills the mapping up to the actual EOF', async()=>{
    const file = Uint8Array.of(10, 11, 12, 13, 14, 15, 16, 17);
    let at = 0;
    const filesystem = {
        open: ()=>0,
        size: ()=>file.length + 2,
        close(){},
        /** @param {number} _handle @param {number} offset */
        seek(_handle, offset){
            at = offset;
        },
        /** @param {number} _handle @param {number} length @param {any} put */
        readInto(_handle, length, put){
            const part = file.subarray(at, at + Math.min(length, 2));
            put(part, 0);
            at += part.length;
            return part.length;
        },
    };
    const opened = await openImageFile(filesystem, null, 'child.exe');
    assert.ok(opened?.bytes.readInto);
    const into = new Uint8Array(8).fill(99);
    opened.bytes.readInto(3, into);
    assert.deepEqual(into, Uint8Array.of(13, 14, 15, 16, 17, 0, 0, 0));
    at = 0;
    const run = await trackedRun();
    const captured = readImageNow(filesystem, 'child.exe', false, run);
    assert.ok(captured instanceof CapturedProgram);
    assert.deepEqual(captured.result(), file);
    captured.dispose();
    run.close();
});

test('mapping an image fills the loader ranges directly from the volume', async()=>{
    const image = syntheticImage(4).file;
    const { filesystem } = await volumeWith(image);
    const opened = await openImageFile(filesystem, null, 'C:\\App\\big.exe');
    assert.ok(opened);
    const reader = opened.bytes;
    const destinations = /** @type {ArrayBufferLike[]} */ ([]);
    const file = {
        ...reader,
        /** @param {number} offset @param {Uint8Array} into */
        readInto(offset, into){
            destinations.push(into.buffer);
            reader.readInto?.(offset, into);
        },
    };
    const mapped = mapImage(file);
    assert.ok(destinations.length > 0, 'mapped sections used the volume reader');
    assert.ok(destinations.every(buffer=>buffer === mapped.bytes?.buffer),
        'the reader filled the actual mapping, without a frame-sized scratch');
    assert.deepEqual(mapped.bytes, mapImage(image).bytes);
});

test('a necessary snapshot for delete-on-close does not allocate a second read buffer', async()=>{
    const image = syntheticImage(4).file;
    const { filesystem } = await volumeWith(image);
    filesystem.read = ()=>assert.fail('an intermediate file was requested');
    const run = await trackedRun();
    const before = readImageNow(filesystem, 'C:\\App\\big.exe', false, run);
    assert.ok(before instanceof CapturedProgram);
    assert.deepEqual(before.result(), image);
    before.dispose();
    run.close();
});

test('a same-thread child warms its PE ranges by identity after the path is gone', async()=>{
    const image = syntheticImage(4).file;
    const place = { space: 'blocks', prefix: 'child/', firstBlock: 5, blockSize: BLOCK,
        size: image.length + ARCHIVE };
    let exists = true;
    let whole = 0;
    const filesystem = {
        open(){
            assert.ok(exists);
            return 1;
        },
        placeOf: ()=>place,
        close(){},
        size(){
            whole++;
            return place.size;
        },
        readInto: ()=>assert.fail('the parent read a whole bundled image'),
    };
    /** @type {Set<string>} */
    const held = new Set();
    const reader = {
        /** @param {string} key @param {any} read */
        with(key, read){
            const at = (Number(key.split('/').pop()) - place.firstBlock) * BLOCK;
            return held.has(key) ? read(image.subarray(at, at + BLOCK)) : undefined;
        },
    };
    const blocks = {
        /** @param {string} space @param {string} name */
        async bring(space, name){
            await Promise.resolve();
            assert.ok(!exists);
            held.add(`${space}/${name}`);
        },
    };
    const path = 'C:\\App\\child.exe';
    assert.equal(readImageNow(filesystem, path, true), null);
    const opening = readProgramImage(filesystem, blocks, path, 'x86', false,
        /** @type {any} */ (reader));
    exists = false;
    const file = await opening;
    assert.ok(file && 'at' in file && !(file instanceof Uint8Array)
        && !(file instanceof CapturedProgram));
    assert.deepEqual(mapImage(file).bytes, mapImage(image).bytes);
    assert.ok(held.size > 0 && held.size <= Math.ceil(image.length / BLOCK));
    assert.equal(file.length, place.size);
    assert.equal(whole, 0);
});

test('a cache miss during local start never reopens a replaced path', async()=>{
    const image = syntheticImage(4).file;
    let opens = 0;
    let closes = 0;
    let position = 0;
    let replaced = false;
    const filesystem = {
        open: ()=>++opens,
        close: ()=>closes++,
        placeOf: ()=>({ space: 'blocks', prefix: 'start/', firstBlock: 0,
            blockSize: BLOCK, size: image.length }),
        size: ()=>image.length,
        /** @param {number} handle @param {number} length @param {any} put */
        readInto(handle, length, put){
            assert.equal(handle, 1);
            assert.ok(replaced);
            assert.equal(closes, 0);
            put(image.subarray(position, position + length), 0);
            position += length;
            return length;
        },
    };
    const blocks = { async bring(){
        await Promise.resolve();
        replaced = true;
    } };
    const reader = /** @type {any} */ ({ with: ()=>undefined });
    const run = await trackedRun();
    const file = await readProgramImage(filesystem, blocks, 'game.exe', 'x86', false, reader, run);
    assert.ok(file instanceof CapturedProgram);
    assert.deepEqual(file.result(), image);
    file.dispose();
    run.close();
    assert.equal(opens, 1);
    assert.equal(closes, 1);
});

test('the local loader falls back if its own fetch cannot keep the mapped blocks', async()=>{
    const image = syntheticImage(4).file;
    let key = '';
    let fetched = 0;
    const file = await localProgramFile({
        with(name, take){
            const at = Number(name) * BLOCK;
            return name === key ? take(image.subarray(at, at + BLOCK)) : undefined;
        },
    }, { space: 'blocks', prefix: '', firstBlock: 0, blockSize: BLOCK, size: image.length }, {
        /** @param {string} _space @param {string} name */
        async bring(_space, name){
            key = name;
            fetched++;
        },
    });
    assert.equal(file, null);
    assert.ok(fetched > 1 && fetched <= Math.ceil(image.length / BLOCK) + 1);
});

test('a bundled program reads only touched blocks and tolerates a one-block cache', ()=>{
    const file = Uint8Array.from({ length: 41 }, (_, i)=>i + 1);
    let held = '';
    /** @type {string[]} */
    const fetched = [];
    const reader = programFile({
        with: (key, take)=>{
            if (held !== key)
            {
                return undefined;
            }
            const at = (Number(key.slice(1)) - 3) * 8;
            return take(file.subarray(at, at + 8));
        },
    }, { space: 'blocks', prefix: 'b', firstBlock: 3, blockSize: 8, size: file.length }, key=>{
        held = key;
        fetched.push(key);
    });
    assert.deepEqual(fetched, []);
    assert.deepEqual(reader.at(7, 12), file.subarray(7, 19));
    assert.deepEqual(fetched, ['b3', 'b4', 'b5']);
    assert.deepEqual(reader.at(40, 100), file.subarray(40));
    assert.deepEqual(fetched, ['b3', 'b4', 'b5', 'b8']);
    assert.equal(reader.at(50, 8).length, 0);
    const into = new Uint8Array(12).fill(255);
    assert.ok(reader.readInto);
    reader.readInto(34, into);
    assert.deepEqual(into, Uint8Array.of(35, 36, 37, 38, 39, 40, 41, 0, 0, 0, 0, 0));
});

test('a missing program range stops retrying if the cache cannot retain it', ()=>{
    let attempts = 0;
    const reader = programFile({ with: ()=>undefined },
        { space: 'blocks', prefix: 'b', firstBlock: 3, blockSize: 8, size: 10 },
        ()=>attempts++);
    assert.throws(()=>reader.at(3, 5), /image block/);
    assert.ok(attempts > 0 && attempts < 10);
});

test('unchanged library opens share the page table and a change separates generations', async()=>{
    const run = await trackedRun();
    const page = 0x1000;
    const bytes = new Uint8Array(4 * page);
    bytes[0] = 15;
    bytes[page + 130] = 2;
    bytes[page + 131] = 3;
    bytes[3 * page] = 10;
    const memory = {
        window: (/** @type {number} */ at, /** @type {number} */ size)=>
            bytes.subarray(at, at + size),
    };
    const module = { base: 0, size: 3 * page + 16 };
    const first = new LibraryImage(memory, module, run);
    const same = new LibraryImage(memory, module, run, first);
    assert.equal(same.pages, first.pages);
    bytes[page + 131] = 8;
    bytes[3 * page] = 0;
    const next = new LibraryImage(memory, module, run, same);
    assert.notEqual(next.pages, same.pages);
    assert.equal(next.pages[0], first.pages[0]);
    assert.equal(next.pages[3], first.pages[2], 'a cleared last page shares the zero page');
    assert.deepEqual(first.slice(page + 130, page + 132), Uint8Array.of(2, 3));
    assert.deepEqual(next.slice(page + 130, page + 132), Uint8Array.of(2, 8));
    assert.equal(first.slice(3 * page, 4 * page)[0], 10);
    assert.equal(next.slice(3 * page, 4 * page).length, 16);
    const alias = new LibraryImage(memory, module, run, next);
    assert.equal(alias.pages, next.pages);
    const short = new LibraryImage(memory, { base: 0, size: page + 131 }, run, next);
    const grown = new LibraryImage(memory, module, run, short);
    assert.deepEqual(grown.slice(0, grown.length), bytes.subarray(0, module.size));
    assert.equal(short.slice(page, 2 * page).length, 131);
    assert.equal(new Uint8Array(run.memory.buffer, first.pages[0].byteOffset, 1)[0], 15);
    const held = run.count();
    assert.throws(()=>new LibraryImage({ window: at=>{
        if (at === page)
        {
            throw new Error('partial read');
        }
        return bytes.subarray(0, page);
    } }, module, run), /partial read/);
    assert.equal(run.count(), held);
    for (const image of [same, first, alias, short, grown])
    {
        image.dispose();
    }
    assert.deepEqual(next.slice(0, next.length), bytes.subarray(0, module.size));
    next.dispose();
    run.close();
});

test('PE headers skip a large DOS stub and consume each borrowed window before the next', ()=>{
    for (const pointer of /** @type {const} */ ([4, 8]))
    {
        const { file } = syntheticImage(pointer);
        const original = parsePe(file, { wide: true });
        const at = 0x10000003;
        const dos = file.slice(0, 64);
        new DataView(dos.buffer).setUint32(0x3c, at, true);
        const scratch = new Uint8Array(4096);
        let total = 0;
        const image = parsePe({ length: 512 * 1024 * 1024,
            at(offset, length){
                assert.ok(length <= scratch.length);
                assert.ok(offset === 0 || offset >= at);
                total += length;
                scratch.fill(0xcc);
                const start = original.peOffset + offset - at;
                const bytes = offset ? file.subarray(start, start + length) : dos;
                scratch.set(bytes);
                return scratch.subarray(0, bytes.length);
            } }, { wide: true });
        assert.deepEqual(image, { ...original, peOffset: at });
        assert.ok(total <= 4096);
    }
});

test('long PE directory and section tables cross windows without losing records', ()=>{
    const { file } = syntheticImage(4);
    const original = parsePe(file);
    const start = original.peOffset;
    const optional = start + 24;
    const dirs = 540;
    const sections = 110;
    const table = optional + 96 + dirs * 8;
    const bytes = new Uint8Array(table + sections * 40);
    bytes.set(file.subarray(0, optional + 96));
    const header = new DataView(bytes.buffer);
    header.setUint16(start + 6, sections, true);
    header.setUint16(start + 20, table - optional, true);
    header.setUint32(optional + 92, dirs, true);
    for (let i = 0; i < dirs; i++)
    {
        header.setUint32(optional + 96 + i * 8, i + 1, true);
        header.setUint32(optional + 100 + i * 8, i + 2, true);
    }
    for (let i = 0; i < sections; i++)
    {
        header.setUint32(table + i * 40 + 12, (i + 1) * 4096, true);
    }
    const scratch = new Uint8Array(4096);
    const parsed = parsePe({ length: bytes.length, at(offset, length){
        assert.ok(length <= scratch.length);
        scratch.fill(0xcc);
        scratch.set(bytes.subarray(offset, offset + length));
        return scratch.subarray(0, length);
    } });
    assert.equal(parsed.directories.length, dirs);
    assert.equal(parsed.sections.length, sections);
    for (let i = 0; i < dirs; i++)
    {
        assert.deepEqual(parsed.directories[i], { address: i + 1, size: i + 2 });
    }
    for (let i = 0; i < sections; i++)
    {
        assert.equal(parsed.sections[i].virtualAddress, (i + 1) * 4096);
    }
    assert.throws(()=>parsePe(bytes.subarray(0, bytes.length - 1)));
});

test('a live header consumes only its requested windows, including a missing page', ()=>{
    const base = 0x100000000;
    const size = 0x2000000;
    const offset = size - 4099;
    const tail = Uint8Array.of(1, 2, 3);
    /** @type {number[][]} */
    const calls = [];
    const read = borrowImage({
        window: (address, length)=>{
            calls.push([address, length]);
            if (address === base + offset)
            {
                return tail;
            }
            throw Object.assign(new Error('test unavailable'), { code: 'GUEST_ACCESS' });
        },
    }, { base, size });
    /** @type {[Uint8Array, number][]} */
    const chunks = [];
    assert.equal(read(offset, 26, (bytes, at)=>chunks.push([bytes, at])), 26);
    assert.deepEqual(calls, [[base + offset, 3], [base + offset + 3, 23]]);
    assert.equal(chunks[0][0], tail);
    assert.deepEqual(chunks[1], [new Uint8Array(23), 3]);
    assert.equal(read(size - 1, 100, bytes=>assert.equal(bytes.length, 1)), 1);
    assert.equal(read(size, 100, ()=>assert.fail()), 0);
    assert.throws(()=>read(offset, 3, ()=>{
        throw Object.assign(new Error('consumer'), { code: 'GUEST_ACCESS' });
    }), /consumer/);
    const short = borrowImage({ window: ()=>tail }, { base, size });
    chunks.length = 0;
    assert.equal(short(0, 5, (bytes, at)=>chunks.push([bytes, at])), 5);
    assert.deepEqual(chunks, [[tail, 0], [new Uint8Array(2), 3]]);
    const broken = borrowImage({ window: ()=>{
        throw new Error('test window');
    } }, { base, size });
    assert.throws(()=>broken(0, 1, ()=>assert.fail()), /test window/);
});

test('image slices skip zero pages, borrow whole pages and preserve changed prefixes', async()=>{
    const run = await trackedRun();
    const page = 4096;
    const bytes = new Uint8Array(3 * page + 31);
    bytes[1] = 9;
    bytes[2 * page + 5] = 3;
    bytes[3 * page + 7] = 2;
    const memory = {
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.subarray(at, at + length),
    };
    const module = { base: 0, size: bytes.length };
    const original = new LibraryImage(memory, module, run);
    bytes[page - 1] = 42;
    const revised = new LibraryImage(memory, module, run, original);
    assert.equal(original.slice(0, page)[page - 1], 0);
    assert.equal(revised.pages[2], original.pages[2]);
    revised.pages[2].subarray = ()=>assert.fail('an entire page needs no smaller view');
    const read = revised.slice(1, bytes.length + 100);
    assert.deepEqual(read, bytes.subarray(1));
    read.fill(0);
    assert.deepEqual(revised.slice(0, bytes.length), bytes);
    assert.equal(revised.slice(bytes.length, bytes.length + 2).length, 0);
    revised.dispose();
    original.dispose();
    run.close();
});

test('a mutable child file is read directly into one Cellar range and kept past close', async()=>{
    const run = await trackedRun();
    const image = syntheticImage(4).file;
    let closes = 0;
    let now = true;
    const filesystem = {
        open: ()=>7,
        size: ()=>image.length,
        close: ()=>closes++,
        /** @param {number} handle @param {number} length @param {any} put */
        readInto(handle, length, put){
            assert.equal(handle, 7);
            assert.equal(length, image.length);
            assert.equal(run.count(), 1, 'already reserved before borrowing a volume page');
            put(image.subarray(0, 64), 0);
            if (!now)
            {
                throw Object.assign(new Error('miss'), { code: 'BLOCK_MISS', blocks: [1] });
            }
            put(image.subarray(64), 64);
            return length;
        },
    };
    const sync = readImageNow(filesystem, 'child.exe', true, run);
    assert.ok(sync instanceof CapturedProgram);
    assert.equal(closes, 1);
    assert.ok(liesIn(sync.result(), run.memory));
    assert.deepEqual(sync.result(), image);
    sync.dispose();
    now = false;
    assert.equal(readImageNow(filesystem, 'child.exe', true, run), null);
    assert.equal(run.count(), 0, 'no partial snapshot survives a miss');
    let fetched = 0;
    const blocks = { async fetch(){
        assert.equal(closes, 2);
        assert.equal(run.count(), 1, 'the prefix already lies in the range we will use');
        fetched++;
        now = true;
    } };
    const file = await readProgramImage(filesystem, blocks, 'child.exe', 'x86', true, null, run);
    assert.ok(file instanceof CapturedProgram);
    assert.equal(closes, 3);
    assert.equal(fetched, 1);
    assert.ok(liesIn(file.result(), run.memory));
    assert.deepEqual(file.result(), image);
    file.dispose();
    now = false;
    await assert.rejects(readProgramImage(filesystem, null, 'child.exe', 'x86', false, null, run),
        /miss/);
    const refused = { ...run, place(){
        throw new NoRoom('test', image.length, 'held');
    } };
    await assert.rejects(readProgramImage(filesystem, blocks, 'child.exe', 'x86', false, null,
        refused), NoRoom);
    assert.equal(closes, 5);
    run.close();
});

test('capturing a mutable executable never stages the file in a host array', async()=>{
    const run = await trackedRun();
    const file = new Uint8Array(1024 * 1024);
    file.set(IMAGES[1][1]);
    file[file.length - 1] = 0x5a;
    const { filesystem } = await volumeWith(file);
    const path = 'C:\\App\\big.exe';
    const allocations = await allocationsDuring(async()=>{
        for (const sync of [true, false])
        {
            const captured = sync ? readImageNow(filesystem, path, true, run)
                : await readProgramImage(filesystem, null, path, 'x86', true, null, run);
            assert.ok(captured instanceof CapturedProgram);
            assert.equal(run.count(), 1);
            assert.ok(liesIn(captured.result(), run.memory));
            assert.equal(captured.used, file.length);
            assert.equal(captured.result().at(-1), 0x5a);
            captured.dispose();
        }
    });
    run.close();
    assert.ok(allocations.every(size=>size < file.length),
        'a hidden file copy would allocate the entire program');
});

test('a film\'s file is read as it plays: missing blocks fetched as it stands, or named first',
    async()=>{
        const { file } = syntheticImage(4);
        /** @type {Set<number>} */
        const here = new Set();
        const filesystem = await createFilesystemModule().create({
            pageFile: await testPageFile(),
            drives: { C: { source: bundleFile(file, here) } } }, await logHost());
        const lost = ()=>assert.fail('nothing is lost');
        assert.equal(openFilm(filesystem, null, 'C:\\App\\none.avi', lost), null);
        /** @type {any[]} */
        const left = [];
        assert.throws(()=>openFilm({ open: ()=>7, close: (/** @type {any} */ one)=>left.push(one),
            size(){
                throw new Error('gone');
            } }, null, 'C:\\App\\lib.dll', lost), /gone/);
        assert.deepEqual(left, [7], 'one whose size is not to be had is not left open');

        const arrive = (/** @type {{ index: number }[]} */ blocks)=>
            blocks.forEach(({ index })=>here.add(index));
        const into = new Uint8Array(100);
        const beside = openFilm(filesystem, { fetchNow: arrive }, 'C:\\App\\lib.dll', lost);
        assert.ok(beside && !beside.missing && !beside.fetch);
        assert.equal(beside.size, file.length);
        assert.equal(beside.read(BLOCK - 50, into), 100);
        assert.deepEqual(into, file.slice(BLOCK - 50, BLOCK + 50));
        assert.deepEqual([...here], [0, 1], 'those alone');
        assert.equal(beside.read(file.length - 10, into), 10, 'fewer at the end alone');
        beside.close();

        here.clear();
        const own = openFilm(filesystem, { fetch: async(/** @type {any[]} */ blocks)=>
            arrive(blocks) }, 'C:\\App\\lib.dll', lost);
        assert.ok(own?.missing && own.fetch);
        assert.throws(()=>own.read(0, into), { code: 'BLOCK_MISS' });
        const missing = own.missing(0, 2 * BLOCK) ?? [];
        assert.deepEqual(missing.map(({ index })=>index), [0, 1]);
        await own.fetch(missing);
        assert.equal(own.missing(0, 2 * BLOCK), null);
        assert.equal(own.read(0, into), 100);
        assert.deepEqual(into, file.slice(0, 100));
        own.close();
        assert.throws(()=>own.read(0, into), 'the handle is closed with it');
    });

test('a film of a bundle fetched on this very thread plays as the film it is', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    for (const [name, bytes, film] of await films())
    {
        /** @type {Set<number>} */
        const here = new Set();
        const filesystem = await createFilesystemModule().create({
            pageFile: await testPageFile(),
            drives: { C: { source: bundleFile(bytes, here) } } }, await logHost());
        const blocks = { fetch: async(/** @type {{ index: number }[]} */ needed)=>
            needed.forEach(({ index })=>here.add(index)) };
        const file = openFilm(filesystem, blocks, 'C:\\App\\lib.dll', error=>
            assert.fail(String(error)));
        assert.ok(file);
        assert.deepEqual((await played(await decoder.openFile(file))).film, film, name);
    }
});

test('one synchronous table scan borrows one handle and releases it on retry or error', async()=>{
    const file = new Uint8Array(buildExe({
        imports: { 'KERNEL32.dll': ['ExitProcess', 'GetCommandLineA'] }, code: ()=>[0xc3],
    }));
    const pe = parsePe(file);
    let splits = 0, at = 0, active = 0, opens = 0, reads = 0, fetched = 0;
    let fault = '';
    const source = {
        open(){
            assert.equal(active++, 0);
            opens++;
            return 0;
        },
        size: ()=>file.length,
        close(){ assert.equal(--active, 0); },
        /** @param {number} h @param {number} offset */
        seek(h, offset){ assert.equal(h, 0); at = offset; },
        /** @param {number} h @param {number} n @param {any} put */
        readInto(h, n, put){
            assert.equal(active, 1);
            reads++;
            if (fault)
            {
                const code = fault;
                fault = '';
                throw Object.assign(new Error(code), { code, blocks: [42] });
            }
            const bytes = file.subarray(at, at + Math.min(n, 3));
            if (put.part && reads % 2)
            {
                splits++;
                const head = Math.min(1, bytes.length);
                put.part(file, at, head, 0);
                put.part(file, at + head, bytes.length - head, head);
            }
            else
            {
                put(bytes, 0);
            }
            at += bytes.length;
            return bytes.length;
        },
    };
    const blocks = { fetchNow(/** @type {number[]} */ requested){
        fetched++;
        assert.equal(active, 0);
        assert.deepEqual(requested, [42]);
    } };
    const opened = await openImageFile(source, blocks, 'image.exe');
    assert.ok(opened);
    opens = 0;
    const expected = readImports(file, pe);
    assert.deepEqual(readImports(opened.bytes, pe), expected);
    assert.ok(reads > 10 && splits > 1);
    assert.equal(opens, 1);
    assert.equal(active, 0);
    fault = 'BLOCK_MISS';
    assert.deepEqual(readImports(opened.bytes, pe), expected);
    assert.equal(opens, 3);
    assert.equal(fetched, 1);
    assert.equal(active, 0);
    fault = 'IO';
    assert.throws(()=>readImports(opened.bytes, pe), /IO/);
    assert.equal(active, 0);
    assert.deepEqual(readImports(opened.bytes, pe), expected);
    assert.equal(active, 0);
    assert.equal(opens, 5);
    const first = opened.bytes.at(0, 4);
    opened.bytes.at(4, 4);
    assert.deepEqual(first, file.slice(0, 4));
});
