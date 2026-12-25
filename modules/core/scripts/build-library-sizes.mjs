#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Writes `src/process/library-sizes.js`: how much room each of the engine's
 * libraries takes, measured by making every one of them on every Windows
 * version and width, the most of them kept. And `library-exports.js`, from the
 * same making: what each exports, for those whose exports are all calls into the
 * engine, so that such a library's image is there before its functions are made.
 *
 *   node scripts/build-library-sizes.mjs            writes it where it is stale
 *   node scripts/build-library-sizes.mjs --check    fails where it is stale
 */

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ALWAYS_LOADED, createApp } from '../src/app.js';
import { WINDOWS_VERSIONS } from '../src/layers/win32/kernel32/versions.js';
import { placedBytes } from '../src/layers/bridge/internal/dispatch.js';
import { Convention, calleeCleanup } from '../src/layers/bridge/internal/conventions.js';
import { libraryPlaces } from '../src/process/library-layout.js';
import { machineBit, textOf } from '../src/process/library-exports-text.js';
import { isMain } from '../../../tools/lib/common.mjs';

const TARGET = new URL('../src/process/library-sizes.js', import.meta.url);
const EXPORTS = new URL('../src/process/library-exports.js', import.meta.url);
/** A program of each width: only its header is read, nothing of it runs. */
const PROGRAMS = { 32: 'hello.exe', 64: 'hello64.exe' };
/** Room enough for any library while it is measured, and all of them below the heap. */
const AMPLE = { granules: 8, pages: 200, stubs: 2400 };
const UNITS = /** @type {const} */ (['granules', 'pages', 'stubs']);

/** Nobody listens: the libraries are made whole all the same. */
const unheard = ()=>{};

/**
 * What every library takes in one process, in the order the process lists them.
 *
 * @param {32 | 64} bits @param {any} windows  A name of `WINDOWS_VERSIONS`.
 * @param {(records: any[]) => any[]} [order]  In which they are made.
 * @param {string} [gpuProfile]  The card the machine shows.
 * @param {(region: string, table: Record<string, any>, exports: any[]) => void} [made]  told of
 *     each library, made whole and not from the list this writes
 */
export async function measured(bits, windows, order = records=>records, gpuProfile = undefined,
    made = unheard)
{
    /** @type {Map<string, Record<'granules' | 'pages' | 'stubs', number>>} */
    const took = new Map();
    /** @type {string[]} */
    const regions = [];
    // Where the next one's routines and stubs go: after what the last one took.
    const next = { pages: 0, stubs: 0 };
    const places = {
        ...libraryPlaces(bits, {}),
        // Each asked for once, in the order they are laid out, and read as it is made.
        of(/** @type {string} */ region){
            if (region.startsWith('<'))
            {
                // Made inside whichever library comes first: apart from them all.
                const shared = regions.push(region);
                return { granules: [0, 0], pages: [800 + shared, 810 + shared],
                    stubs: [26000 + shared * 10, 26100 + shared * 10] };
            }
            const at = (regions.push(region) - 1) * AMPLE.granules;
            return {
                granules: [at, at + AMPLE.granules],
                get pages(){
                    return [next.pages, next.pages + AMPLE.pages];
                },
                get stubs(){
                    return [next.stubs, next.stubs + AMPLE.stubs];
                },
            };
        },
        granules: 200 * AMPLE.granules, pages: 1000, stubs: 30000, made,
        took(/** @type {string} */ region, /** @type {any} */ taken){
            took.set(region, taken);
            if (!region.startsWith('<'))
            {
                next.pages += taken.pages;
                next.stubs += taken.stubs;
            }
        },
        // The libraries every process has are made before any other, there as here.
        async measure(/** @type {any[]} */ records){
            for (const record of [...ALWAYS_LOADED.map(name=>records.find(({ name: each })=>
                each.toLowerCase() === `${name}.dll`)), ...order(records)])
            {
                await record.bring?.();
                record.place?.();
            }
        },
    };
    const executable = new Uint8Array(await readFile(
        new URL(`../test/fixtures/${PROGRAMS[bits]}`, import.meta.url)));
    // With the code an option adds: a process that asks for it has the same places.
    const app = await createApp(/** @type {any} */ ({ executable, windows, gpuProfile,
        win32: { userWords: true }, libraryPlaces: places }));
    await app.dispose();
    return new Map(regions.map(region=>[region, took.get(region)]));
}

/** Whether an export is a call into the engine and nothing else. @param {any} fn */
const isTrap = fn=>!fn.code && !fn.data && !fn.guest && !fn.long && !fn.preserveResult;

/** A library's exports as listed, null where one is more than a call into the engine.
 * @param {Record<string, any>} table @param {any[]} exports */
const listOf = (table, exports)=>(Object.values(table).every(isTrap)
    ? textOf(exports.map(({ name, ordinal })=>({ name, ordinal, popBytes: calleeCleanup(
        table[name].convention ?? Convention.STDCALL, placedBytes(name, table[name])) }))) : null);

/** Both files' text for this build. */
export async function librarySizes(){
    /** By library, the machines (`machineBit`) of each text; null where one has more than calls.
     * @type {Map<string, Map<string, number> | null>} */
    const lists = new Map();
    /** @type {Map<string, number[][]>} */
    const most = new Map();
    // The machine with an NVIDIA card last: the libraries its driver brings lie after every
    // other, so that they leave no gap where there is none, and no address hangs on the card.
    for (const gpuProfile of [undefined, 'sm4'])
    {
        for (const [index, bits] of /** @type {[number, 32 | 64][]} */ ([[0, 32], [1, 64]]))
        {
            for (const windows of Object.keys(WINDOWS_VERSIONS))
            {
                const machine = machineBit(Object.keys(WINDOWS_VERSIONS).indexOf(windows), bits);
                /** @param {string} region @param {any} table @param {any[]} exports */
                const made = (region, table, exports)=>{
                    const text = listOf(table, exports);
                    const forms = lists.get(region) ?? (lists.has(region) ? null : new Map());
                    // One whose exports hang on more than the machine, a card's say, has no list.
                    const listed = text !== null && forms !== null
                        && ![...forms].some(([other, on])=>other !== text && on & machine);
                    lists.set(region, listed ? forms.set(text, (forms.get(text) ?? 0) | machine)
                        : null);
                };
                for (const [region, taken] of await measured(bits, windows, undefined, gpuProfile,
                    made))
                {
                    const widths = most.get(region) ?? [[0, 0, 0], [0, 0, 0]];
                    most.set(region, widths);
                    UNITS.forEach((unit, i)=>{
                        widths[index][i] = Math.max(widths[index][i], taken?.[unit] ?? 0);
                    });
                }
            }
        }
    }
    const lines = [...most].map(([region, widths])=>
        `    '${region}': [${widths.map(sizes=>`[${sizes.join(', ')}]`).join(', ')}],\n`);
    const listed = [...lists].flatMap(([region, forms])=>(forms === null ? []
        : [`    '${region}': [\n${[...forms].map(([text, machines])=>
            `        [${machines}, '${text}'],\n`).join('')}    ],\n`]));
    return { sizes: `/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The room each of the engine's libraries takes, in a 32-bit process and in a
 * 64-bit one: 64 KiB granules of the modules' window, 4 KiB pages of the
 * engine's span, slots of the stub table - the most any Windows version needs
 * (\`library-layout.js\`). Written by scripts/build-library-sizes.mjs.
 *
 * @type {Readonly<Record<string, readonly [readonly number[], readonly number[]]>>}
 */
export const LIBRARY_SIZES = Object.freeze({
${lines.join('')}});
`, exports: `/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the libraries export whose exports are all calls into the engine: by library, the
 * machines (\`machineBit\`) that have each list, and the list (\`library-exports-text.js\`).
 * Written by scripts/build-library-sizes.mjs.
 *
 * @type {Readonly<Record<string, readonly (readonly [number, string])[]>>}
 */
/* eslint-disable max-len */
export const LIBRARY_EXPORTS = Object.freeze({
${listed.join('')}});
` };
}

/** @param {{ check?: boolean }} [options] @returns {Promise<boolean>} whether it was stale */
export async function buildLibrarySizes({ check = false } = {}){
    const { sizes, exports } = await librarySizes();
    let stale = false;
    for (const [target, text] of /** @type {const} */ ([[TARGET, sizes], [EXPORTS, exports]]))
    {
        const differs = await readFile(target, 'utf8').catch(()=>'') !== text;
        if (differs && !check)
        {
            await writeFile(target, text);
        }
        stale ||= differs;
    }
    return stale;
}

if (isMain(import.meta.url))
{
    const check = process.argv.includes('--check');
    const stale = await buildLibrarySizes({ check });
    console.log(`library sizes: ${!stale ? 'up to date' : check ? 'stale' : 'written'}`
        + ` (${fileURLToPath(TARGET)})`);
    process.exit(stale && check ? 1 : 0);
}
