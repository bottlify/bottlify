/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a list of an earlier run's regions would be worth to the next one (`two-runs.mjs`), from
 * two runs of one program:
 *
 *     node tools/run/game.mjs ID ... --cork-config '{"madeLog":"rows"}' --made one.json
 *     node tools/translator/recipe.mjs one.json two.json [--ahead 200,500,1000] [--json]
 */

import { readFileSync } from 'node:fs';
import { isMain, option } from '../lib/common.mjs';
import { alike, regionsOf, spared } from './two-runs.mjs';

/** @param {string} path @returns {import('./two-runs.mjs').Made[]} */
function madeIn(path){
    const made = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(made) || made.length === 0
        || made.some(one=>!(one?.interpreted?.length > 0)))
    {
        // An executor busy as it was asked may not have answered: half a run is no run.
        throw new Error(`not measured: ${path} has no rows of an executor (--cork-config `
            + '\'{"madeLog":"rows"}\' with --made FILE; one executor always answers)');
    }
    return made;
}

/** @param {string[]} argv */
function main(argv){
    const ahead = `${option(argv, '--ahead', '200,500,1000')}`.split(',').map(Number);
    const [one, two] = argv.filter(arg=>arg.endsWith('.json')).map(madeIn);
    if (two === undefined)
    {
        throw new Error('usage: node tools/translator/recipe.mjs one.json two.json [--ahead 200,500]');
    }
    const counts = alike(regionsOf(one), regionsOf(two));
    const stretches = spared(one, two, ahead);
    if (argv.includes('--json'))
    {
        console.log(JSON.stringify({ alike: counts, stretches }));
        return;
    }
    const share = (/** @type {number} */ part, /** @type {number} */ of)=>
        (of === 0 ? '-' : `${(100 * part / of).toFixed(1)} %`);
    const [all, address, bytes, form] = counts;
    console.log(`the second run made ${all.regions} regions of ${(all.bytes / 1024).toFixed(0)} KB;`
        + ` the first had ${[['one there', address], ['of the same bytes', bytes],
            ['made alike', form]].map(([what, of])=>`${what} ${
            share(/** @type {any} */ (of).regions, all.regions)} (${
            share(/** @type {any} */ (of).bytes, all.bytes)} of the bytes)`).join(', ')}`);
    const row = (/** @type {(string | number)[]} */ cells)=>
        console.log(cells.map(cell=>`${cell}`.padStart(11)).join(''));
    row(['s', 'M interp.', 'not made', 'by the list', ...ahead.map(most=>`${most} ahead`)]);
    const told = (/** @type {string} */ name, /** @type {typeof stretches} */ of)=>{
        const sum = (/** @type {(one: typeof stretches[0]) => number} */ what)=>
            of.reduce((total, each)=>total + what(each), 0);
        const interpreted = sum(each=>each.all);
        row([name, (interpreted / 1e6).toFixed(1), share(sum(each=>each.unmade), interpreted),
            share(sum(each=>each.listed), interpreted),
            ...ahead.map((_, i)=>share(sum(each=>each.ahead[i]), interpreted))]);
    };
    stretches.forEach(each=>told(`${(each.at - stretches[0].at) / 1000}`, [each]));
    told('all', stretches);
}

if (isMain(import.meta.url))
{
    main(process.argv.slice(2));
}
