/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library loaded as data (LOAD_LIBRARY_AS_DATAFILE, LOAD_LIBRARY_AS_IMAGE_RESOURCE) reads
 * the same whether its file lies in a bundle, mapped and read where it is touched, or is one
 * the program has, copied: the file as it is, or laid out and not moved.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @typedef {import('../../../tools/fixtures/file-programs.mjs').Step} Step */

const FRAME = 0x10000;
/** What the library carries, in frames. */
const CARRIED = 32;
const AS_DATAFILE = 0x2;
const AS_IMAGE_RESOURCE = 0x20;

/** Words of it, each its own place, and a relocation that must not be made. */
const library = buildExe({ dll: true, imageBase: 0x10000000,
    imports: { 'KERNEL32.dll': ['ExitProcess'] },
    data: { pointer: [0, 0, 0, 0x10], carried: Array.from({ length: CARRIED * FRAME },
        (_, at)=>(at >> 8) * 7 + at & 0xff) },
    relocations: { pointer: [0] }, code: ()=>[0xb8, 1, 0, 0, 0, 0xc2, 12, 0] });

/** Places looked at: the headers, the sections' starts, inside, and the last word. */
const PLACES = [0, 0x3c, 0x400, 0x1000, 0x2000, 0x3000, 5 * FRAME + 12, CARRIED * FRAME];

/**
 * What a program finds in the library loaded so, twice, let go of between.
 *
 * @param {32 | 64} bits @param {number} flags @param {boolean} bundled
 * @param {boolean} [flatSpace]  the space in one run, where a mapping this long is read at once
 */
async function read(bits, flags, bundled, flatSpace = true){
    // The handle has a low bit set: 1 for the file as it is, 2 for one laid out.
    const mark = flags === AS_DATAFILE ? 1 : 2;
    const files = await countedBundle({ [bundled ? 'lib.dll' : 'other.dll']: library });
    const look = /** @type {Step[]} */ ([
        { call: 'LoadLibraryExA', with: [{ text: 'C:\\lib.dll' }, 0, flags], into: 'lib' },
        ...PLACES.map(at=>({ peek: 'lib', at: at - mark }))]);
    const app = await createApp({ bundle: files.bundle, cork: { config: { flatSpace } },
        files: bundled ? [] : [{ path: 'C:\\lib.dll', bytes: library }],
        executable: programOf(bits, [...look,
            { call: 'FreeLibrary', with: [{ of: 'lib' }], into: 'freed' }, { note: 'freed' },
            ...look]) });
    try
    {
        assert.equal(await app.run({ timeoutMs: 30000 }), 0);
        const journal = await app.files.read('C:\\journal.bin');
        const { sourced, filled } = (await app.debug.tables()).find(
            (/** @type {any} */ table)=>table.name === 'cpu').metrics.frames;
        return { words: [...new Uint32Array(journal.buffer, journal.byteOffset,
            journal.length / 4)], sourced, filled };
    }
    finally
    {
        await app.dispose();
        await files.cleanup();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [how, flags] of /** @type {const} */ ([['the file as it is', AS_DATAFILE],
        ['laid out', AS_IMAGE_RESOURCE]]))
    {
        test(`a library loaded as data, ${how}, is read where it is touched (${bits}-bit)`,
            { timeout: 60000 }, async()=>{
                const mapped = await read(bits, flags, true);
                const touched = await read(bits, flags, true, false);
                const copied = await read(bits, flags, false);
                assert.deepEqual(mapped.words, copied.words);
                assert.deepEqual(touched.words, copied.words);
                assert.equal(mapped.words[0], library[0] | library[1] << 8 | library[2] << 16
                    | library[3] << 24, 'its headers');
                assert.equal(mapped.words[PLACES.length], 1, 'let go of');
                assert.equal(copied.sourced, 0);
                assert.ok(mapped.sourced >= 2 * CARRIED, `${mapped.sourced} the file's`);
                assert.ok(touched.sourced >= 2 * CARRIED, `${touched.sourced} the file's`);
                assert.ok(touched.filled <= 2 * 6, `${touched.filled} of them read`);
            });
    }
}
