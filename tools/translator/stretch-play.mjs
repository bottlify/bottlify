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
 *     node tools/translator/stretch-play.mjs FILE [--root TREE] [--cork JSON] [--ways]
 *         [--image FILE[@BASE]]...
 *
 * It plays the record twice. First held to it: every crossing met in its order, at its address
 * and, where it was recorded with `--stretch-proof`, with the guest's memory as it was. Then
 * for the time, the sums left out, from an empty translator: in milliseconds of this machine,
 * whose noise is in them. `pe-count.mjs --stretch` counts machine instructions instead, the
 * same on any machine, and is what a translator is judged by.
 *
 * With `--ways` it is played once more with cork counting how control went between blocks, and
 * told by the thousand of the program's instructions: how its calls went, why one was not
 * formed into its caller, how it came back, and how a jump back was taken (`Mechanism` in
 * layout.js says what each is). The counting costs time and is no part of the plays before it.
 *
 * `--image` gives an exe or a dll the stretch ran, at the base in hex the run had it at (its
 * own unless given): cork's `functionStarts` and `functionStops` know functions by it, as a
 * record holds memory and no file. An image the record has no code of is an error, and so are
 * those settings with no image. It is told how often each rule met something.
 *
 * What is not in it is said last: the engine's own work between the crossings, by the share it
 * had of the recorded run, and the graphics.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stretchHost } from '../lib/stretch-host.mjs';
import { askedAlike, imageAt, tellImage } from '../lib/stretch-image.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} other */
const text = (name, other)=>(args.includes(name) ? args[args.indexOf(name) + 1] : other);
const file = args[0];
if (file === undefined || file.startsWith('--'))
{
    console.error('usage: node tools/translator/stretch-play.mjs FILE [--root TREE] [--cork JSON]'
        + ' [--ways] [--image FILE[@BASE]]...');
    process.exit(2);
}
const root = resolve(text('--root', fileURLToPath(new URL('../../', import.meta.url))));
const cork = JSON.parse(text('--cork', '{}'));

/** `Mechanism`'s counts as they are told, those of one question together.
 * @type {[string, string[]][]} */
const WAYS = [
    ['calls', ['CALL_FORMED', 'CALL_PREDICTED', 'CALL_LINKED', 'CALL_REL', 'CALL_INDIRECT',
        'CALL_LEFT', 'CALL_ELSEWHERE', 'EMPTY_RETURN']],
    ['a callee was apart for', ['APART_UNPREDICTED', 'APART_MISSED', 'APART_TRANSLATED',
        'APART_BLOCKS', 'APART_BYTES', 'APART_SHAPE', 'APART_NESTED', 'APART_FULL']],
    ['returns', ['RET_FORMED', 'RET_TO_CALL', 'RET_LEFT']],
    ['jumps back', ['JUMP_LOOP', 'JUMP_DISPATCH', 'JUMP_OUT']],
    ['through the entry hash', ['TRANSFER']],
    ['an inc or dec that computes the carry it keeps', ['CARRY_UNKNOWN']],
];

/** The middle and the greatest of some figures. @param {number[]} figures */
const middleAndWorst = figures=>{
    const sorted = figures.toSorted((one, two)=>one - two);
    return [sorted[sorted.length >> 1], sorted[sorted.length - 1]];
};

const given = args.filter((_, i)=>args[i - 1] === '--image');
askedAlike(cork, given);
const held = await stretchHost(root, file, cork);
const { header } = held;
console.log(`${file}: ${(header.instructions / 1e6).toFixed(0)} M instructions, ${header.presents
} frames, ${header.frames.length} of the guest's 64 KB frames backed at its start${
    header.cuts === 0 ? '' : `, ${header.cuts} turns cut in a loop that makes no call`}`);
const met = held.play({});
console.log(`met as recorded: ${met.crossings} crossings${met.excused?.length > 0
    ? `, ${met.excused.join(' and ')} otherwise at a cut and no part of its loop` : ''}`);

const images = given.map(one=>imageAt(held.host, one));
for (const { name, base, pages } of images)
{
    console.log(`${name} at 0x${base.toString(16)}: ${pages.same} of the ${pages.met} pages of`
        + ' its code in the record are the file\'s');
}
const { play, host } = await stretchHost(root, file, cork);
images.forEach(one=>tellImage(host, one));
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
if (images.length > 0)
{
    const { byFunction: by } = host.cork().diagnostics();
    console.log(`by the images' functions: ${Object.entries(by).map(([what, times])=>
        `${what} ${times}`).join(', ')}`);
}
const { all, guest } = header.ms;
console.log(`not in it: the engine's work at the crossings and between turns, ${
    (all - guest).toFixed(0)} of the recorded run's ${all.toFixed(0)} ms, and the graphics`);
if (args.includes('--ways'))
{
    const counted = await stretchHost(root, file,
        { ...cork, blockProfile: true, copyCauses: true });
    images.forEach(one=>tellImage(counted.host, one));
    const ran = counted.play({ proof: false }).instructions;
    const { mechanisms, copies, heldBytes = 0 } = counted.host.cork().diagnostics();
    if (!mechanisms || Object.values(mechanisms).every(count=>count === 0))
    {
        throw new Error('not measured: this tree counted no way between blocks');
    }
    console.log(`by the thousand of ${(ran / 1e6).toFixed(0)} M instructions:`);
    for (const [title, names] of WAYS)
    {
        console.log(`  ${title}: ${names.map(name=>`${name} ${
            name in mechanisms ? (mechanisms[name] / ran * 1000).toFixed(2) : 'not counted'}`)
            .join(', ')}`);
    }
    if (copies === undefined)
    {
        throw new Error('not measured: this tree does not say why code is held twice');
    }
    const { bytes, distinct, again: second = {}, copies: by } = copies;
    console.log(`guest code its regions hold: ${bytes} bytes, ${distinct} distinct (${
        (bytes / distinct).toFixed(2)}x), in ${(heldBytes / 1024).toFixed(0)} KB of wasm. Held`
        + ' once, by why it is held again: the wasm it would save, by its share of the bytes, and'
        + ' the ways between regions it would add by the thousand instructions:');
    for (const [why, { bytes: again, blocks, crossed }] of Object.entries(by))
    {
        console.log(`  ${why.padEnd(8)} ${String(blocks).padStart(6)} blocks ${
            (again / bytes * heldBytes / 1024).toFixed(0).padStart(7)} KB ${crossed === undefined
            ? 'not counted' : (crossed / ran * 1000).toFixed(2).padStart(8)}`);
    }
    console.log(`  again, by what the second region of an entry has other than the first: ${
        Object.entries(second).map(([what, one])=>`${what} ${one.regions} regions ${
            (one.bytes / bytes * heldBytes / 1024).toFixed(0)} KB`).join(', ') || 'none'}`);
}
process.exit(0);
