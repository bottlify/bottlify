/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Cellar's speed workloads over several trees, a row at a time, the trees by turns: one fresh
 * process a value, its place in the round changing, so what the machine does meanwhile falls on
 * all of them within seconds. Every value is appended to OUT as it comes.
 *
 *   node by-row.mjs run CELLAR OUT.jsonl ROUNDS NAME=TREE,NAME=TREE... 'ROW|ROW'
 *   node by-row.mjs weigh OUT.jsonl NEW/BASE...      (NEW and BASE are names, or names by +)
 *
 * CELLAR is the checkout whose workloads are timed, TREE a directory holding a commit's `src`.
 * `weigh` prints the median of the rounds' ratios and its 95 % interval by bootstrap; slower
 * only where all of the interval is past 1.03. Give one commit twice to see what is noise.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [verb, ...args] = process.argv.slice(2);
const SLOWER = 1.03;
const RESAMPLES = 4000;

/** @param {number[]} values */
const median = values=>{
    const sorted = [...values].sort((a, b)=>a - b);
    const half = sorted.length >> 1;
    return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

if (verb === 'run')
{
    const [cellar, out, rounds, trees, rows] = args;
    const { quiet } = await import(pathToFileURL(join(cellar, 'scripts/quiet-cores.mjs')).href);
    const arms = trees.split(',').map(one=>one.split('='));
    for (const row of rows.split('|'))
    {
        for (let round = 0; round < Number(rounds); round++)
        {
            const order = arms.map((_, k)=>arms[(k + round) % arms.length]);
            for (const [arm, tree] of round % 2 ? order.reverse() : order)
            {
                const { quiet: idle } = quiet();
                const said = execFileSync(process.execPath,
                    [join(cellar, 'scripts/bench-workloads.mjs'), tree, row], { encoding: 'utf8' });
                const ns = JSON.parse(said.trim().split('\n').at(-1) ?? '{}')[row];
                if (!(ns > 0))
                {
                    throw new Error(`${row} on ${arm}: not measured`);
                }
                appendFileSync(out, `${JSON.stringify({ row, round, arm, ns, quiet: idle })}\n`);
            }
        }
    }
}
else if (verb === 'weigh')
{
    const [file, ...pairs] = args;
    const values = readFileSync(file, 'utf8').trim().split('\n').map(line=>JSON.parse(line))
        .filter(one=>one.ns > 0);
    let state = 12345;
    // Seeded, so the same values give the same interval.
    const random = ()=>{
        state = (Math.imul(state ^ (state >>> 15), 1 | state) + 0x6D2B79F5) | 0;
        return (state >>> 0) / 2 ** 32;
    };
    for (const row of new Set(values.map(one=>one.row)))
    {
        const here = values.filter(one=>one.row === row);
        for (const pair of pairs)
        {
            const [now, base] = pair.split('/').map(names=>names.split('+'));
            /** @param {string[]} names @param {number} round */
            const logOf = (names, round)=>names.reduce((sum, arm)=>sum + Math.log(here.find(
                one=>one.arm === arm && one.round === round)?.ns ?? NaN), 0) / names.length;
            const ratios = [...new Set(here.map(one=>one.round))]
                .map(round=>logOf(now, round) - logOf(base, round)).filter(Number.isFinite);
            if (ratios.length === 0)
            {
                console.log(`${row}  ${pair}  not measured`);
                continue;
            }
            const medians = Array.from({ length: RESAMPLES }, ()=>median(ratios.map(
                ()=>ratios[Math.floor(random() * ratios.length)]))).sort((a, b)=>a - b);
            const [low, high] = [0.025, 0.975].map(at=>Math.exp(medians[RESAMPLES * at]));
            console.log(`${row}  ${pair}  ${Math.exp(median(ratios)).toFixed(3)}`
                + ` (${low.toFixed(2)}-${high.toFixed(2)}), ${ratios.length} rounds`
                + `  ${low > SLOWER ? 'SLOWER' : high < 1 / SLOWER ? 'faster' : 'no difference'}`);
        }
    }
}
else
{
    console.error('usage: node by-row.mjs run|weigh ... (see the head of this file)');
    process.exitCode = 1;
}
