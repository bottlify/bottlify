/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stretch of a run recorded by `tools/run/game.mjs --stretch`, a game's in its level, played
 * on this machine with nothing of the engine around it: whether the record is whole, and what
 * the program's own code takes a frame.
 *
 *     node tools/translator/stretch-play.mjs FILE [--root TREE] [--cork JSON]
 *
 * It plays the record twice. First held to it: every crossing met in its order, at its address
 * and, where it was recorded with `--stretch-proof`, with the guest's memory as it was. Then
 * for the time, the sums left out, from an empty translator: in milliseconds of this machine,
 * whose noise is in them. `pe-count.mjs --stretch` counts machine instructions instead, the
 * same on any machine, and is what a translator is judged by.
 *
 * What is not in it is said last: the engine's own work between the crossings, by the share it
 * had of the recorded run, and the graphics.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stretchHost } from '../lib/stretch-host.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} other */
const text = (name, other)=>(args.includes(name) ? args[args.indexOf(name) + 1] : other);
const file = args[0];
if (file === undefined || file.startsWith('--'))
{
    console.error('usage: node tools/translator/stretch-play.mjs FILE [--root TREE] [--cork JSON]');
    process.exit(2);
}
const root = resolve(text('--root', fileURLToPath(new URL('../../', import.meta.url))));
const cork = JSON.parse(text('--cork', '{}'));

/** The middle and the greatest of some figures. @param {number[]} figures */
const middleAndWorst = figures=>{
    const sorted = figures.toSorted((one, two)=>one - two);
    return [sorted[sorted.length >> 1], sorted[sorted.length - 1]];
};

const held = await stretchHost(root, file, cork);
const { header } = held;
console.log(`${file}: ${(header.instructions / 1e6).toFixed(0)} M instructions, ${header.presents
} frames, ${header.frames.length} of the guest's 64 KB frames backed at its start${
    header.cuts === 0 ? '' : `, ${header.cuts} turns cut in a loop that makes no call`}`);
const met = held.play({});
console.log(`met as recorded: ${met.crossings} crossings${met.excused?.length > 0
    ? `, ${met.excused.join(' and ')} otherwise at a cut and no part of its loop` : ''}`);

const { play } = await stretchHost(root, file, cork);
/** The time at each crossing, and the instructions by then. @type {[number, number][]} */
const crossings = [];
const began = performance.now();
const { instructions, frames } = play({ proof: false, crossed: done=>{
    crossings.push([performance.now() - began, done]);
} });
const took = performance.now() - began;
console.log(`the program's code alone: ${took.toFixed(0)} ms, ${
    (instructions / took / 1000).toFixed(0)} M instructions a second`);
if (frames.length > 1)
{
    let next = 0;
    const times = frames.map(at=>{
        while (crossings[next][1] < at)
        {
            next++;
        }
        return crossings[next][0];
    });
    const between = (/** @type {number[]} */ marks)=>marks.slice(1)
        .map((mark, i)=>mark - marks[i]);
    const [middle, most] = middleAndWorst(between(frames));
    const [usual, worst] = middleAndWorst(between(times));
    console.log(`a frame: ${(middle / 1e6).toFixed(2)} M instructions, the most ${
        (most / 1e6).toFixed(2)}; ${usual.toFixed(2)} ms, the longest ${worst.toFixed(2)}`);
}
const { all, guest } = header.ms;
console.log(`not in it: the engine's work at the crossings and between turns, ${
    (all - guest).toFixed(0)} of the recorded run's ${all.toFixed(0)} ms, and the graphics`);
process.exit(0);
