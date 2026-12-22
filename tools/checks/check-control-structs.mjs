/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a common control reads or writes a structure in guest memory by a number: a
 * `guest.u32(at + 12)` is right at one pointer width only, and eight controls written so read a
 * 64-bit program's items at 32-bit offsets. A control declares its structures in
 * `comctl32/structs.js` and reads a field by its name (`fieldsIn`), at the process's width.
 *
 * The controls still written the old way are the baseline (`control-structs-baseline.json`), by
 * file and count. A file past its count fails; a file under it fails too, until `--write`
 * records the smaller count, so a control once put right stays so.
 *
 *     node tools/checks/check-control-structs.mjs [--write] [--list]
 *
 * What it cannot see: a structure read through a view of bytes copied out. Whether each
 * message's structure is the one declared is `comctl32/struct-messages.test.js`'s to say.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const CONTROLS = new URL('../../modules/core/src/layers/win32/comctl32/', import.meta.url);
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

if (isMain(import.meta.url))
{
    /** @type {Record<string, number>} */
    const found = {};
    for (const name of readdirSync(fileURLToPath(CONTROLS)).sort())
    {
        // structs.js is where the declared reading and writing itself is.
        if (!name.endsWith('.js') || /^structs\.js$|\.(test|itest|fixture)\.js$/.test(name))
        {
            continue;
        }
        const lines = byNumber(readFileSync(new URL(name, CONTROLS), 'utf8'));
        if (lines.length > 0)
        {
            found[name] = lines.length;
        }
        if (process.argv.includes('--list'))
        {
            lines.forEach(line=>console.log(`${name}:${line}`));
        }
    }
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(found, null, 4)}\n`);
    }
    /** @type {Record<string, number>} */
    const known = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const names = [...new Set([...Object.keys(found), ...Object.keys(known)])]
        .filter(name=>(found[name] ?? 0) !== (known[name] ?? 0));
    for (const name of names)
    {
        const [now, was] = [found[name] ?? 0, known[name] ?? 0];
        console.error(now > was
            ? `${name}: ${now} reads and writes by a number, the baseline ${was}: declare the`
                + ' structure in comctl32/structs.js and use its fields'
            : `${name}: ${now}, fewer than the baseline ${was}: run --write to keep it`);
    }
    console.log(`control structs: ${Object.values(found).reduce((sum, count)=>sum + count, 0)}`
        + ` by a number in ${Object.keys(found).length} files`);
    process.exitCode = names.length > 0 ? 1 : 0;
}
