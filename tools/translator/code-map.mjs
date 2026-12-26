/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a scan of an image's code finds before it runs (`modules/cork/src/runtime/code-map.js`)
 * and what it costs: the time, first in the process and again, the longest step a
 * translator's batch would wait for, the memory held on the way and the map's size.
 * With `--run`, the program runs to its end with these arguments after it, and the blocks
 * that ran are looked for in the map.
 *
 *     node tools/translator/code-map.mjs IMAGE... [--run 'vm 2'] [--json]
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createApp } from '../../modules/core/src/app.js';
import { headOf } from '../../modules/cork/src/image.js';
import { functionAt, isBlockIn, isWeakIn } from '../../modules/cork/src/runtime/code-map.js';
import { codeMapSteps } from '../../modules/cork/src/runtime/code-map-made.js';
import { readerOf } from '../../modules/cork/src/testing/images.js';
import { isMain } from '../lib/common.mjs';

setFlagsFromString('--expose-gc');
/** What is no longer held is let go of, so that `held` is this scan's alone. */
const collect = /** @type {() => void} */ (runInNewContext('gc'));

/**
 * An image's map and what making it took.
 *
 * @param {Uint8Array} file
 */
export function scanned(file){
    collect();
    const before = process.memoryUsage().arrayBuffers;
    const steps = codeMapSteps(readerOf(file));
    let ms = 0, longest = 0, slowest = 0, count = 0, held = 0;
    for (;;)
    {
        const began = performance.now();
        const { done, value } = steps.next();
        const took = performance.now() - began;
        ms += took;
        slowest = took > longest ? count : slowest;
        longest = Math.max(longest, took);
        if (count++ % 64 === 0)
        {
            held = Math.max(held, process.memoryUsage().arrayBuffers - before);
        }
        if (done)
        {
            return { map: value, ms, longest, slowest, steps: count, held };
        }
    }
}

/**
 * Of the blocks that ran, how many the map does not know, and how many of the runs were theirs.
 *
 * @param {Uint8Array} map @param {[number, number][]} ran  by offset, how often
 */
export function missedBy(map, ran){
    const missed = ran.filter(([at])=>!isBlockIn(map, at));
    const runs = (/** @type {[number, number][]} */ of)=>of.reduce((sum, [, n])=>sum + n, 0);
    return { blocks: ran.length, missed: missed.length, runs: runs(ran), missedRuns: runs(missed),
        ownerless: ran.filter(([at])=>isBlockIn(map, at) && functionAt(map, at) < 0).length };
}

/** The blocks of the image at `base` that a program ran in translated code, by offset.
 * @param {Uint8Array} executable @param {string} args @param {{ base: number, size: number }} of
 * @returns {Promise<[number, number][]>} */
async function ranIn(executable, args, { base, size }){
    const app = await createApp({ executable, exitNotice: false,
        commandLine: `program.exe ${args}`, cork: { config: { blockProfile: true } } });
    try
    {
        await app.run({ timeoutMs: 600_000, maxTurns: Number.MAX_SAFE_INTEGER });
        const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        const blocks = /** @type {[number, number][]} */ (cpu?.metrics?.cork?.blockCounts ?? []);
        return blocks.filter(([at, count])=>count > 0 && at >= base && at < base + size)
            .map(([at, count])=>[at - base, count]);
    }
    finally
    {
        await app.dispose();
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--run');
    const args = at < 0 ? null : argv.splice(at, 2)[1];
    const json = argv.includes('--json');
    for (const path of argv.filter(one=>one !== '--json'))
    {
        const file = new Uint8Array(readFileSync(path));
        const first = scanned(file);
        const again = scanned(file);
        const head = headOf(file);
        if (first.map === null || head === null)
        {
            console.log(`${basename(path)}: no image, or none with code`);
            continue;
        }
        const { map } = first;
        const code = head.sections.reduce((sum, one)=>
            sum + (one.code ? one.end - one.start : 0), 0);
        let blocks = 0, functions = 0, weak = 0;
        for (const { start, end } of head.sections.filter(one=>one.code))
        {
            for (let place = start; place < end; place++)
            {
                blocks += Number(isBlockIn(map, place));
                functions += Number(functionAt(map, place) === place);
                weak += Number(isWeakIn(map, place));
            }
        }
        const found = { image: basename(path), bits: head.bits, code, functions, weak, blocks,
            map: map.length, ms: [first.ms, again.ms], longest: [first.longest, again.longest],
            steps: first.steps, held: first.held,
            ...args === null ? {} : { ran: missedBy(map, await ranIn(file, args, head)) } };
        if (json)
        {
            console.log(JSON.stringify(found));
            continue;
        }
        const ms = (/** @type {number[]} */ of)=>of.map(one=>one.toFixed(1)).join(', ');
        console.log(`${found.image}: ${head.bits}-bit, ${code >> 10} KB of code: ${functions}`
            + ` functions, ${weak} known by data alone, ${blocks} blocks; the map ${map.length}`
            + ` bytes, ${(map.length / code).toFixed(3)} a byte of code`);
        console.log(`  first and again: ${ms(found.ms)} ms, the longest step`
            + ` ${ms(found.longest)} ms of ${first.steps}; ${(first.held / 2 ** 20).toFixed(1)}`
            + ' MB held on the way');
        if (found.ran !== undefined)
        {
            const { blocks: all, missed, runs, missedRuns, ownerless } = found.ran;
            console.log(`  ran '${args}': ${all} blocks, ${missed} not in the map`
                + ` (${(100 * missedRuns / Math.max(1, runs)).toFixed(2)} % of the runs),`
                + ` ${ownerless} of no function`);
        }
    }
}
