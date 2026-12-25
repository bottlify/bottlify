/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread did in a saved CPU profile (`game.mjs --cpu-profile`, DevTools): its shares of
 * work, waiting in a spin, asleep in a wait and idle, a line a file.
 *
 *     node tools/read/thread-time.mjs <file.cpuprofile>...
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isMain } from '../lib/common.mjs';
import { describeThreadTime, threadTime } from '../lib/thread-time.mjs';

if (isMain(import.meta.url))
{
    const files = process.argv.slice(2);
    if (files.length === 0)
    {
        console.error('usage: node tools/read/thread-time.mjs <file.cpuprofile>...');
        process.exit(2);
    }
    for (const file of files)
    {
        console.log(`${basename(file)}: ${
            describeThreadTime(threadTime(JSON.parse(readFileSync(file, 'utf8'))))}`);
    }
}
