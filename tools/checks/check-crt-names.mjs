#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every name Windows' C runtimes export is ours too, or in the list of those absent, which only
 * shrinks: a call of an absent one is a loss at run time (`decisions.md` A345), and this says of
 * all of them beforehand. `crt-names.json` has each runtime's names, at both widths and at one,
 * from Wine's record of the DLLs' export tables; C++ names and ucrtbase's `_o_` ones, second names
 * of the rest, are left out.
 *
 *     node tools/checks/check-crt-names.mjs [--write] [--list]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { engineExports } from '../lib/engine-exports.mjs';
import { isMain } from '../lib/common.mjs';

const NAMES = new URL('./crt-names.json', import.meta.url);

/** @typedef {{ both: string[], i386: string[], x64: string[], absent: string[] }} Runtime
 *     Each a list of lines of names, but `absent`, a name each: `name`, or `name (x64)` where one
 *     width alone lacks it. */

/** @param {string[]} lines */
const words = lines=>lines.flatMap(line=>line.split(' ')).filter(Boolean);

/**
 * What a runtime lacks of its names, as `absent` says it.
 *
 * @param {Runtime} runtime @param {{ i386: ReadonlySet<string>, x64: ReadonlySet<string> }} ours
 * @returns {string[]}
 */
export function lacking({ both, i386, x64 }, ours){
    const lost = { i386: words([...both, ...i386]).filter(name=>!ours.i386.has(name)),
        x64: words([...both, ...x64]).filter(name=>!ours.x64.has(name)) };
    return [...new Set([...lost.i386, ...lost.x64])].sort().map(name=>
        lost.i386.includes(name) && lost.x64.includes(name) ? name
            : `${name} (${lost.i386.includes(name) ? 'i386' : 'x64'})`);
}

if (isMain(import.meta.url))
{
    /** @type {Record<string, Runtime>} */
    const runtimes = JSON.parse(readFileSync(NAMES, 'utf8'));
    const [i386, x64] = [await engineExports(32), await engineExports(64)];
    let wrong = 0;
    for (const [library, runtime] of Object.entries(runtimes))
    {
        const now = lacking(runtime, { i386: i386.get(library) ?? new Set(),
            x64: x64.get(library) ?? new Set() });
        const lost = now.filter(name=>!runtime.absent.includes(name));
        const found = runtime.absent.filter(name=>!now.includes(name));
        console.log(`${library}: ${now.length} names absent of ${words([...runtime.both,
            ...runtime.i386, ...runtime.x64]).length}`);
        if (process.argv.includes('--list'))
        {
            console.log(`  ${now.join(' ')}`);
        }
        if (lost.length > 0)
        {
            wrong++;
            console.error(`  not there, and not known to be: ${lost.join(' ')}`);
        }
        else if (found.length > 0 && !process.argv.includes('--write'))
        {
            wrong++;
            console.error(`  there now, run with --write: ${found.join(' ')}`);
        }
        else
        {
            runtime.absent = now;
        }
    }
    if (process.argv.includes('--write') && wrong === 0)
    {
        writeFileSync(NAMES, `${JSON.stringify(runtimes, null, 1)}\n`);
    }
    process.exit(wrong > 0 ? 1 : 0);
}
