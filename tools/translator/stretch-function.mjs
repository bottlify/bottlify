/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What one function of a program costs, taken out of a recorded stretch and called alone.
 *
 *     node tools/translator/stretch-function.mjs FILE ENTRY... [--from CROSSING] [--seconds 5]
 *         [--cold MB] [--ways] [--root TREE] [--cork JSON]
 *
 * FILE is of `tools/run/game.mjs --stretch`, ENTRY a function's first byte, in hex, where the run
 * had it. The stretch is played to the first entry past `--from`, and the function called from
 * there with the registers and memory it had, for `--seconds`; the figure is the middle one of
 * the last half of the rounds, as V8 is long in making the good code. A round of a short function
 * is many calls, between which what it wrote stays.
 *
 * `--cold` plays by turns, all as warm, rounds before which so many megabytes of others' were
 * read, to tell the processor's cache from the code. `--ways` counts how control went.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { functionOf } from '../lib/stretch-function.mjs';
import { readStretch, stretchHost } from '../lib/stretch-host.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} other */
const text = (name, other)=>(args.includes(name) ? args[args.indexOf(name) + 1] : other);
const [file, ...rest] = args;
const end = rest.findIndex(one=>one.startsWith('--'));
const entries = rest.slice(0, end < 0 ? rest.length : end).map(one=>parseInt(one, 16));
if (file === undefined || entries.length === 0 || entries.some(one=>!(one > 0)))
{
    console.error('usage: node tools/translator/stretch-function.mjs FILE ENTRY...'
        + ' [--from CROSSING] [--seconds 5] [--cold MB] [--ways] [--root TREE] [--cork JSON]');
    process.exit(2);
}
const root = resolve(text('--root', fileURLToPath(new URL('../../', import.meta.url))));
const cork = JSON.parse(text('--cork', '{}'));
const from = Number(text('--from', '1'));
const seconds = Number(text('--seconds', '5'));
/** The instructions of a round, and the rounds of each arm by turns. */
const ROUND = 3e6;
const TURNS = 60;
const MB = 1 << 20;
const others = new Uint8Array(Number(text('--cold', '0')) * MB);

/** @param {number[]} figures */
const middle = figures=>figures.toSorted((one, two)=>one - two)[figures.length >> 1];
/** @param {number} instructions @param {number} ms */
const rate = (instructions, ms)=>`${(instructions / ms / 1000).toFixed(0)} M a second, ${
    (ms * 1e6 / instructions).toFixed(2)} ns an instruction`;

const record = readStretch(file);
let failed = false;
for (const entry of entries)
{
    const open = async(/** @type {object} */ more = {})=>functionOf(
        (await stretchHost(root, record, { ...cork, ...more })).host, record, { entry, from });
    try
    {
        const alone = await open();
        const times = Math.max(1, Math.round(ROUND / alone.instructions));
        const round = ()=>{
            alone.restore();
            return alone.call(times);
        };
        /** @type {ReturnType<typeof round>[]} */
        const rounds = [];
        for (const until = performance.now() + seconds * 1000; performance.now() < until;)
        {
            rounds.push(round());
        }
        const warm = rounds.slice(rounds.length >> 1);
        const { instructions } = warm[0] ?? round();
        console.log(`0x${entry.toString(16)}: ${(instructions / times).toFixed(0)
        } instructions a call, ${alone.pages} pages written, ${times} calls a round, ${
            rounds.length} rounds: ${rate(instructions, middle(warm.map(one=>one.ms)))
        }; the first ${rate(instructions, rounds[0].ms)}`);
        if (others.length > 0)
        {
            /** @type {number[][]} */
            const [near, far] = [[], []];
            for (let k = 0; k < TURNS; k++)
            {
                near.push(round().ms);
                alone.restore();
                for (let at = 0; at < others.length; at += 64)
                {
                    others[at]++;
                }
                far.push(alone.call(times).ms);
            }
            console.log(`  by turns: ${rate(instructions, middle(near))}; after ${
                others.length / MB} MB of others': ${rate(instructions, middle(far))}`);
        }
        if (args.includes('--ways'))
        {
            const { host } = await stretchHost(root, record, { ...cork, blockProfile: true });
            const counted = functionOf(host, record, { entry, from });
            const ways = ()=>({ ...host.cork().diagnostics().mechanisms });
            const before = ways();
            const ran = counted.call(times).instructions;
            console.log(`  by the thousand: ${Object.entries(ways())
                .map(([what, count])=>/** @type {const} */ ([what,
                    (count - (before[what] ?? 0)) / ran * 1000]))
                .filter(([, count])=>count >= 0.05).sort((one, two)=>two[1] - one[1])
                .map(([what, count])=>`${what} ${count.toFixed(1)}`).join(', ')}`);
        }
    }
    catch (e){
        failed = true;
        console.log(`0x${entry.toString(16)}: ${/** @type {Error} */ (e).message}`);
    }
}
process.exit(failed ? 1 : 0);
