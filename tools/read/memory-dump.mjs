/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each browser process held by allocator, read again from a memory-infra trace
 * (`game.mjs --memory-dump S` or `/memory` writes `game-*-memory.json`):
 * the same lines the report has, or every allocator with `--json`, or the allocators
 * under a path with `--under PREFIX` (`--under v8`, `--under partition_alloc`).
 *
 *   node tools/read/memory-dump.mjs <game-*-memory.json> [--json] [--under PREFIX]
 */

import { readFileSync } from 'node:fs';
import { memoryLines, summariseMemory } from '../lib/memory-dump.mjs';

const argv = process.argv.slice(2);
const file = argv.find(one=>!one.startsWith('--') && argv[argv.indexOf(one) - 1] !== '--under');
if (!file)
{
    console.log('usage: memory-dump.mjs <game-*-memory.json> [--json] [--under PREFIX]');
    process.exit(1);
}
const trace = JSON.parse(readFileSync(file, 'utf8'));
const processes = summariseMemory(Array.isArray(trace) ? { traceEvents: trace } : trace);
if (processes.length === 0)
{
    console.log('not measured: the trace holds no memory dump');
    process.exit(1);
}
const under = argv.includes('--under') ? argv[argv.indexOf('--under') + 1] : null;
if (argv.includes('--json'))
{
    console.log(JSON.stringify(processes, null, 1));
}
else if (under !== null)
{
    const mb = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(1).padStart(8);
    for (const one of processes)
    {
        const rows = one.allocators.filter(a=>a.name === under || a.name.startsWith(`${under}/`))
            .sort((a, b)=>(a.name < b.name ? -1 : 1));
        if (rows.length > 0)
        {
            console.log(`${one.name} (pid ${one.pid}):  effective MB, size MB`);
            for (const a of rows)
            {
                console.log(`  ${mb(a.effective)} ${mb(a.size)}  ${a.name}`);
            }
        }
    }
}
else
{
    console.log(memoryLines(processes).join('\n'));
}
