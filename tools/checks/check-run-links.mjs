/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when core opens a side of a Cellar link other than through `linkSide`
 * (`modules/core/src/system/run-link.js`).
 *
 * Cellar places long records in the run arena. The core side additionally reports
 * typed delivery failures without losing unrelated errors. A file (tests and fixtures
 * aside) that calls one of the three opens must use `linkSide`.
 *
 *     node tools/checks/check-run-links.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE = join(ROOT, 'modules/core/src');

/** A call that opens a side of a Cellar link: `openLink(`, `joined({`, the run's `attach(`. */
const OPENS = [/\bopenLink\(/, /\bjoined\(\{/, /\brun\.attach\(/];

/**
 * Whether `code` opens a side of a link without `linkSide`.
 *
 * @param {string} code
 */
export function opensBare(code){
    return OPENS.some(open=>open.test(code)) && !/\blinkSide\(/.test(code);
}

/** @param {string} dir @returns {string[]} */
const sources = dir=>readdirSync(dir, { withFileTypes: true }).flatMap(entry=>{
    const path = join(dir, entry.name);
    if (entry.isDirectory())
    {
        return sources(path);
    }
    return /\.m?js$/.test(entry.name) && !/\.(test|itest|fixture)\.m?js$/.test(entry.name)
        ? [path] : [];
});

if (isMain(import.meta.url))
{
    const files = sources(SOURCE);
    const bare = files.filter(file=>opensBare(readFileSync(file, 'utf8')));
    for (const file of bare)
    {
        console.error(`${relative(ROOT, file)}: opens a side of a Cellar link without linkSide`
            + ' (system/run-link.js): missing delivery failure handling');
    }
    if (bare.length > 0)
    {
        process.exit(1);
    }
    console.log(`check-run-links: ${files.length} files, every link opened through linkSide`);
}
