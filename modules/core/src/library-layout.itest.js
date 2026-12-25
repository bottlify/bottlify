/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's libraries lie where `process/library-sizes.js` says, in any
 * process: the file is what making every library on every Windows needs, and
 * a library's image - its trampolines, and so the routines and stubs they
 * jump to - is the same bytes whatever was loaded before it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ALWAYS_LOADED, createApp } from './app.js';
import { libraryPlaces } from './process/library-layout.js';
import { WINDOWS_VERSIONS } from './layers/win32/kernel32/versions.js';
import { buildLibrarySizes } from '../scripts/build-library-sizes.mjs';

test('the libraries\' sizes are what making each of them needs, no less and no more',
    { timeout: 120000 }, async()=>{
        assert.equal(await buildLibrarySizes({ check: true }), false,
            'src/process/library-sizes.js is stale: npm run build');
    });

const SECTION_WRITABLE = 0x80000000;

/**
 * An image but its writable sections: what a runtime publishes there, the
 * program's environment among it, is a pointer to data no code is made of.
 *
 * @param {Uint8Array} image
 */
function fixedBytes(image){
    const bytes = image.slice();
    const view = new DataView(bytes.buffer);
    const header = view.getUint32(0x3c, true);
    const sections = header + 24 + view.getUint16(header + 20, true);
    for (let i = 0; i < view.getUint16(header + 6, true); i++)
    {
        const at = sections + i * 40;
        if ((view.getUint32(at + 36, true) & SECTION_WRITABLE) !== 0)
        {
            const from = view.getUint32(at + 12, true);
            bytes.fill(0, from, from + view.getUint32(at + 8, true));
        }
    }
    return bytes;
}

/**
 * Every library's image in a process that makes them in an order of its own.
 *
 * @param {32 | 64} bits @param {(names: any[]) => any[]} order
 * @param {string} [windows]
 * @param {boolean} [whole]  each with its functions, and not by the build's list of them
 */
async function images(bits, order, windows = undefined, whole = false){
    /** @type {Map<string, string>} */
    let made = new Map();
    /** @param {any[]} all @param {any} memory */
    const measure = async(all, memory)=>{
        const first = ALWAYS_LOADED.map(name=>all.find(record=>
            record.name.toLowerCase() === `${name}.dll`));
        const records = [...first, ...order(all.filter(record=>!first.includes(record)))];
        for (const record of records)
        {
            await record.bring();
            record.place();
        }
        made = new Map(records.map(record=>[`${record.name}@${record.base.toString(16)}`,
            createHash('sha1').update(fixedBytes(memory.window(record.base, record.size)))
                .digest('hex')]));
    };
    const app = await createApp(/** @type {any} */ ({
        executable: new Uint8Array(await readFile(new URL(
            `../test/fixtures/${bits === 64 ? 'hello64' : 'hello'}.exe`, import.meta.url))),
        windows, libraryPlaces: { ...libraryPlaces(bits), measure, made: whole ? ()=>{} : null },
    }));
    const { leftOutAt64 } = app.diagnostics()
        .find((/** @type {any} */ layer)=>layer.name === 'app').metrics;
    await app.dispose();
    return { made, leftOutAt64 };
}

test('a library laid out by the build\'s list is the one its functions make, on every machine',
    { timeout: 240_000 }, async()=>{
        for (const windows of Object.keys(WINDOWS_VERSIONS))
        {
            for (const bits of /** @type {const} */ ([32, 64]))
            {
                const { made: listed } = await images(bits, all=>all, windows);
                const { made: whole } = await images(bits, all=>all, windows, true);
                assert.ok(whole.size > 150, `${whole.size} libraries`);
                assert.deepEqual([...whole].filter(([name, hash])=>listed.get(name) !== hash)
                    .map(([name])=>name), [], `${windows}, ${bits} bits`);
            }
        }
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a ${bits}-bit process's libraries are the same bytes whatever order they load in`,
        { timeout: 120000 }, async()=>{
            const { made: first, leftOutAt64 } = await images(bits, all=>all);
            const { made: second } = await images(bits, all=>[...all].reverse());
            assert.ok(first.size > 150, `${first.size} libraries`);
            assert.deepEqual([...first].filter(([name, hash])=>second.get(name) !== hash)
                .map(([name])=>name), []);
            // Every system export runs at 64 bits - its x86-64, its handler's trap,
            // or a variable - but these, i386 alone: a new export that is i386
            // guest code and nothing else shows here, before a program calls it.
            const crt = ['msvcrt.dll', 'CRTDLL.dll', 'MSVCR71.dll', 'MSVCR80.dll', 'MSVCR90.dll',
                'MSVCR120.dll', 'ucrtbase.dll'];
            assert.deepEqual([...leftOutAt64].sort(), bits === 32 ? []
                : crt.flatMap(dll=>[`${dll}!_EH_prolog`, `${dll}!_chkesp`]).sort());
        });
}
