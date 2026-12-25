/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The part of `jsc-heap.mjs` that Bun runs: a program of `endless-programs.mjs` on the
 * engine of a tree, and the heap of this thread read as it goes. Prints JSON.
 *
 *     bun tools/run/jsc-heap-run.mjs <root> <program> <settle s> <window s>
 */

import { heapStats } from 'bun:jsc';
import { setTimeout as sleep } from 'node:timers/promises';
import { ENDLESS } from '../lib/endless-programs.mjs';

const [root, name, settle, seconds] = process.argv.slice(2);
/** Milliseconds between two readings. */
const EVERY = 200;

await import(`${root}/modules/cork/src/testing/workspace.preload.js`);
const { createApp } = await import(`${root}/modules/core/src/app.js`);
const { program, cores } = ENDLESS[name];
const app = await createApp({ executable: program(), imagePath: 'C:\\step.exe',
    ...(cores ? { cpu: { cores } } : {}) });
app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
    throw new Error(`the program exited ${code}`);
}).catch((/** @type {Error} */ e)=>{
    console.error(e.message);
    process.exit(1);
});
const calls = ()=>app.debug.tables().find((/** @type {any} */ layer)=>
    layer.name === 'bridge').metrics.calls;
await sleep(Number(settle) * 1000);
const from = { calls: calls(), at: performance.now() };
const readings = [];
while (performance.now() - from.at < Number(seconds) * 1000)
{
    await sleep(EVERY);
    const { heapSize, heapCapacity, extraMemorySize } = heapStats();
    readings.push({ heapSize, heapCapacity, extraMemorySize, rss: process.memoryUsage().rss });
}
console.log(JSON.stringify({ steps: calls() - from.calls,
    seconds: (performance.now() - from.at) / 1000, readings }));
process.exit(0);
