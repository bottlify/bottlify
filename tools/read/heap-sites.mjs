#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which JS functions made a run's garbage: V8's sampling heap profiles (`game.mjs
 * --heap-profile`, a `-heap-N.heapprofile` a worker beside the report; a bench's
 * `--profile`) summed by the allocating function, a built-in's bytes its JS caller's,
 * a block a worker, in bytes a second and a frame. The window is the one the run wrote
 * into the profile, or `--seconds` and `--frames`.
 *   node tools/read/heap-sites.mjs <profile...> [--seconds S] [--frames N] [--top 25] [--json]
 */

import { readFileSync } from 'node:fs';
import { isMain, number } from '../lib/common.mjs';
import { NOT_MEASURED, heapSites, siteLines } from '../lib/heap-sites.mjs';

/** The options that take a value. */
const VALUED = ['--seconds', '--frames', '--top'];

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const files = argv.filter((arg, at)=>!arg.startsWith('--') && !VALUED.includes(argv[at - 1]));
    if (files.length === 0)
    {
        console.error('usage: heap-sites.mjs <profile...> [--seconds S] [--frames N] [--top 25]'
            + ' [--json]');
        process.exit(2);
    }
    const read = files.map(file=>{
        const profile = JSON.parse(readFileSync(file, 'utf8'));
        const window = profile.bottlify ?? {};
        return { name: String(window.name || file).replace(/^.*\//, ''), ...heapSites(profile, { interval: window.interval }),
            seconds: number(argv, '--seconds', window.seconds ?? 0),
            frames: number(argv, '--frames', window.frames ?? 0), garbage: window.garbage };
    }).sort((a, b)=>b.total - a.total);
    if (argv.includes('--json'))
    {
        console.log(JSON.stringify(read, null, 1));
    }
    else
    {
        for (const one of read)
        {
            const [head, ...rows] = siteLines(one, { ...one, top: number(argv, '--top', 25) });
            const lived = one.garbage === 'old' ? ' (what died young left out)' : '';
            console.log([`${one.name}: ${head}${lived}`, ...rows, ''].join('\n'));
        }
    }
    if (read.some(one=>one.samples === 0))
    {
        console.error(NOT_MEASURED);
        process.exitCode = 1;
    }
}
