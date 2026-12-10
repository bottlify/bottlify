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
