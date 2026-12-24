#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What it costs to ask which pages of a range were written since the last look, which every
 * buffer, texture and constant drawn from the program's memory asks: a watch over a buffer of
 * `--bytes` through the real cork host, another executor of the process beginning and ending
 * runs of guest code meanwhile, as a second one does.
 *
 *   node tools/bench/write-looks.mjs [--tree <dir>] [--bytes 2097152] [--rounds 60]
 *
 * A line a case: the median microseconds a look over the rounds after a third of them, the
 * lowest and the highest, and how many pages the last look answered, which has to be the same
 * in both trees. `--tree` times another checkout with this script.
 */

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const tree = resolve(flag('--tree', join(import.meta.dirname, '../..')));
const whole = Number(flag('--bytes', String(2 << 20)));
const rounds = Number(flag('--rounds', '60'));
const PAGE = 4096;
const pages = whole / PAGE;
if (!Number.isInteger(pages) || pages < 1 || !(rounds >= 3))
{
    throw new Error(`--bytes ${whole} --rounds ${rounds}: whole pages, and three rounds or more`);
}
/** @param {string} path */
const from = path=>import(pathToFileURL(join(tree, 'modules/core/src', path)).href);
const { createCorkHost } = await from('layers/cpu/internal/cork-host.js');
const { createWriteClock } = await from('layers/cpu/internal/write-clock.js');
const { testAccount } = await from('layers/cpu/testing.fixture.js');
const engine = await from('../../cork/src/index.js');
const { placeTestWorkspace } = await from('../../cork/src/testing/workspace.fixture.js');
const { createMemory } = await import('@bottlify/cellar');

await placeTestWorkspace();
const run = await createMemory({ memory: { hot: 2 ** 29, window: 2 ** 29 } });
const host = createCorkHost(/** @type {any} */ ({ memoryBudget: testAccount(), run, engine,
    space: 2 ** 31, memorySize: 2 ** 29,
    cork: { sliceMs: Infinity, hashSlots: 1 << 16, flatSpace: true } }));
const at = 0x1000000;
host.back(at, at + whole);
// The process's other executor: in a run of guest code at every look, each time another.
const epochs = [0, 1];
const clock = createWriteClock({
    take: (/** @type {number} */ address, /** @type {number} */ length,
        /** @type {number[]} */ out)=>host.takeWrites(address, length, out) ?? 0,
    epochs: ()=>{
        epochs[1] += 2;
        return epochs;
    },
}, run);
const watch = clock.watch(at, whole);
watch.take(at, whole);
watch.take(at, whole);

/** @param {string} what @param {number} looks  a round @param {() => number[]} look */
const time = (what, looks, look)=>{
    const all = [];
    let answered = 0;
    for (let round = 0; round < rounds; round++)
    {
        const start = performance.now();
        for (let k = 0; k < looks; k++)
        {
            answered = look().length;
        }
        all.push((performance.now() - start) * 1000 / looks);
    }
    const kept = all.slice(Math.floor(rounds / 3)).sort((a, b)=>a - b);
    console.log(`${what}: ${kept[kept.length >> 1].toFixed(3)} us a look (${kept[0].toFixed(3)} to `
        + `${kept[kept.length - 1].toFixed(3)}), ${answered} pages answered`);
};
console.log(`${tree}, a buffer of ${pages} pages, ${rounds} rounds, node ${process.versions.node}`);
for (const count of [1, 5, 50, 200, 512].filter(most=>most <= pages))
{
    time(`${count} clean pages`, 2000, ()=>watch.take(at, count * PAGE));
}
const written = Math.floor(pages / 4);
time(`${pages} pages, ${written} of them written since`, 200, ()=>{
    host.markWritten(at, written * PAGE);
    return watch.take(at, whole);
});
process.exit(0);
