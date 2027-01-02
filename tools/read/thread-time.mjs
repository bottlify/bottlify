/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread did in a saved CPU profile (`game.mjs --cpu-profile`, DevTools): its shares of
 * work, waiting in a spin, asleep in a wait and idle, a line a file. With `--work`, what the work
 * was made of - our JavaScript, wasm, the browser's calls - and our functions, the costliest first,
 * until they are 95 % of our JavaScript (`--most N` of them).
 *
 *     node tools/read/thread-time.mjs [--work [--most N]] <file.cpuprofile>...
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isMain, number } from '../lib/common.mjs';
import { describeThreadTime, describeWork, threadTime } from '../lib/thread-time.mjs';

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const most = number(argv, '--most', Infinity);
    const files = argv.filter((given, at)=>!given.startsWith('--') && argv[at - 1] !== '--most');
    if (files.length === 0)
    {
        console.error('usage: node tools/read/thread-time.mjs [--work [--most N]] <file.cpuprofile>...');
        process.exit(2);
    }
    for (const file of files)
    {
        const profile = JSON.parse(readFileSync(file, 'utf8'));
        console.log(`${basename(file)}: ${argv.includes('--work')
            ? describeWork(profile, most).join('\n') : describeThreadTime(threadTime(profile))}`);
    }
}
