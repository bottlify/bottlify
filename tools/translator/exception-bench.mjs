/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an exception costs a program: a raise taken by `__except` and a C++
 * throw taken by `catch`, by the frames between, at each width.
 *
 *   node tools/translator/exception-bench.mjs [--rounds 3] [--bits 32|64]
 */

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { createApp } from '../../modules/core/src/app.js';
import { isMain } from '../lib/common.mjs';

/** @param {string} name @returns {Promise<string>} what the program printed */
async function run(name){
    const app = await createApp({ executable: new Uint8Array(await readFile(new URL(
        `../../modules/core/test/fixtures/${name}.exe`, import.meta.url))) });
    try
    {
        let text = '';
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ said)=>{
            text += said;
        });
        const code = await app.run({ timeoutMs: 120000, maxTurns: Infinity });
        if (code !== 0)
        {
            throw new Error(`${name}: exit code ${code}, so an exception was not taken: ${text}`);
        }
        return text;
    }
    finally
    {
        await app.dispose();
    }
}

/**
 * A run's lines, each a kind, its frames and the microseconds of one exception.
 *
 * @param {string} text
 */
export function costs(text){
    const rows = [...text.matchAll(/^(\S+) (\d+) (\d+) (\d+) (\d+) $/gm)];
    if (rows.length === 0)
    {
        throw new Error(`not measured: the program printed ${JSON.stringify(text)}`);
    }
    return rows.map(([, kind, depth, count, ticks, frequency])=>({ kind, depth: Number(depth),
        micros: Number(ticks) / Number(frequency) * 1e6 / Number(count) }));
}

/** @param {string[]} args */
async function main(args){
    /** @param {string} flag @param {string} value */
    const option = (flag, value)=>(args.includes(flag) ? args[args.indexOf(flag) + 1] : value);
    const rounds = Number(option('--rounds', '3'));
    console.log(`us an exception, the median of ${rounds} rounds of 3000 (min..max); node ${
        process.versions.node}, ${os.cpus()[0]?.model ?? 'processor not recorded'}, load ${
        os.loadavg()[0].toFixed(1)} on ${os.cpus().length} cores`);
    for (const bits of option('--bits', '32,64').split(','))
    {
        /** @type {{ kind: string, depth: number, micros: number }[][]} */
        const runs = [];
        for (let round = 0; round < rounds; round++)
        {
            runs.push(costs(await run(bits === '64' ? 'excost64' : 'excost')));
        }
        runs[0].forEach(({ kind, depth }, row)=>{
            const each = runs.map(one=>one[row].micros).sort((a, b)=>a - b);
            const [median, least, most] = [each[each.length >> 1], each[0], each[each.length - 1]]
                .map(value=>value.toFixed(1));
            console.log(`${bits}-bit ${kind.padEnd(4)} ${String(depth).padStart(3)} frames ${
                median.padStart(8)}  (${least}..${most})`);
        });
    }
}

if (isMain(import.meta.url))
{
    await main(process.argv.slice(2));
}
