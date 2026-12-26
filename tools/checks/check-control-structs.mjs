/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a common control or gdi32 reads or writes a structure in guest memory by a number:
 * a `guest.u32(at + 12)` is right at one pointer width only. Eight controls written so read a
 * 64-bit program's items at 32-bit offsets, and gdi32 a D3DKMT_CREATEDCFROMMEMORY. Each folder
 * declares its structures in its `structs.js` and reads a field by its name, at the process's
 * width.
 *
 * What is no structure's field - a pointer alone, a picture's bytes - is in the baseline
 * (`control-structs-baseline.json`): each file's places by kind, and each kind with why it is
 * right at both widths. The counts are kept by hand, for a new place has to be given a kind.
 *
 *     node tools/checks/check-control-structs.mjs [--list]
 *
 * What it cannot see: a structure read through a view of bytes copied out. Whether each
 * message's structure is the one declared is `comctl32/struct-messages.test.js`'s to say.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const WIN32 = new URL('../../modules/core/src/layers/win32/', import.meta.url);
/** The folders held to it, each with its structures in its `structs.js`. */
const FOLDERS = ['comctl32', 'gdi32'];
const BASELINE = new URL('./control-structs-baseline.json', import.meta.url);

/** One number of guest memory read or written at an address the control reckoned. */
const BY_NUMBER = /\bguest\s*\.\s*(?:set)?(?:[ui](?:8|16|32|64)s?|f32|f64|ptr|iptr|Ptr|Iptr|F32|F64|8|16|32s?|64)\s*\(/g;

/**
 * The places a source does so, each by its line.
 *
 * @param {string} source
 * @returns {number[]}
 */
export const byNumber = source=>[...source.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g,
    comment=>comment.replace(/[^\n]/g, ' ')).matchAll(BY_NUMBER)]
    .map(match=>source.slice(0, match.index).split('\n').length);

/**
 * What is wrong between the places found, by file, and the baseline.
 *
 * @param {Record<string, number>} found
 * @param {{ kinds: Record<string, string>, files: Record<string, Record<string, number>> }} known
 * @returns {string[]}
 */
export const unexplained = (found, { kinds, files })=>[
    ...Object.entries(files).flatMap(([name, places])=>Object.keys(places)
        .filter(kind=>!kinds[kind]).map(kind=>`${name}: ${kind} is a kind with no reason given`)),
    ...[...new Set([...Object.keys(found), ...Object.keys(files)])].flatMap(name=>{
        const now = found[name] ?? 0;
        const was = Object.values(files[name] ?? {}).reduce((sum, count)=>sum + count, 0);
        return now === was ? [] : [now > was
            ? `${name}: ${now} reads and writes by a number, ${was} explained: declare the`
                + ' structure in its folder\'s structs.js and use its fields, or give the place'
                + ' its kind'
            : `${name}: ${now}, fewer than the ${was} explained: take them off`];
    })];

if (isMain(import.meta.url))
{
    /** @type {Record<string, number>} */
    const found = {};
    const names = FOLDERS.flatMap(folder=>readdirSync(fileURLToPath(new URL(folder, WIN32)))
        .sort().map(file=>`${folder}/${file}`));
    for (const name of names)
    {
        // structs.js is where the declared reading and writing itself is.
        if (!name.endsWith('.js') || /\/structs\.js$|\.(test|itest|fixture)\.js$/.test(name))
        {
            continue;
        }
        const lines = byNumber(readFileSync(new URL(name, WIN32), 'utf8'));
        if (lines.length > 0)
        {
            found[name] = lines.length;
        }
        if (process.argv.includes('--list'))
        {
            lines.forEach(line=>console.log(`${name}:${line}`));
        }
    }
    const wrong = unexplained(found, JSON.parse(readFileSync(BASELINE, 'utf8')));
    wrong.forEach(line=>console.error(line));
    console.log(`control structs: ${Object.values(found).reduce((sum, count)=>sum + count, 0)}`
        + ` by a number in ${Object.keys(found).length} files, ${wrong.length} not explained`);
    process.exitCode = wrong.length > 0 ? 1 : 0;
}
