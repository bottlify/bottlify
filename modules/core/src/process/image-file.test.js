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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openImageFile } from './libraries.js';
import { testPageFile } from './page-file.fixture.js';
import { createMemoryStore } from '../layers/filesystem/internal/memory-store.fixture.js';
import { createFilesystemModule } from '../layers/filesystem/module.js';
import { logHost } from '../layers/log/testing.fixture.js';
import { mapImage } from '../layers/loader/internal/image.js';
import { parsePe, readExports, readImports } from '../layers/loader/internal/pe.js';
import { syntheticImage } from '../layers/loader/internal/synthetic-image.fixture.js';
import { buildExe } from '../../../../tools/fixtures/make-pe.mjs';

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
        assert.equal(opened.bytes.length, file.length);
        assert.equal(opened.lies, null, 'no bundle holds it');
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
