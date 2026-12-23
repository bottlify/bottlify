/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The dynamic instruction mix of a cork run, and what each part of it costs.
 *
 *   node tools/translator/cork-mix.mjs <game-...-blocks.json> [--bundle id] [--top 30]
 *       [--image gamex86.dll@0x5500000]... [--file path/on/disk.dll@0x2dea000]...
 *
 * The blocks file is what `tools/run/game.mjs` writes beside its report
 * for a run with `--cork-config '{"blockProfile":true}'`: every executed block
 * start and how often it ran. Each block of the bundle's entry image is decoded
 * from its start to the next counted block or the first control transfer, and
 * every instruction is weighted by its block's executions -- the mix the
 * program actually ran, by operation and by operand form.
 *
 * Beside each, the wasm bytes the form took where it stands: the regions that hold most of
 * the executions are formed again from the images and emitted as a run emits them (flat, the
 * stack loose), and `profileForms` weighs each instruction's bytes by how often it ran, as a
 * game's own report does. An instruction priced as a region of its own pays the entry, the
 * exit and flags nobody reads, up to thirty times what it costs in its block. The report's
 * table is of the run's own regions and is the better one where both are had; this one takes
 * any image and tells stack slots from other memory. 32-bit images only.
 * Blocks outside the entry image and the `--image` ones are counted only.
 *
 * `--runs` adds the runs of two and three forms in a row within a block, by how
 * often they ran: the combinations a translator could do as one -- a compare and
 * its branch, `fld; fmul; faddp`, a copy through a register -- rank first. A
 * profile written by `tools/translator/launch-probe.mjs --cork-out` (`blockCounts`) reads as
 * one of game.mjs's.
 *
 * `--calls` reads the same profile for the shape of the run's calls instead
 * (cork-calls.mjs, its options there): direct, indirect and import calls and
 * the registers live around them, what a benchmark of calling conventions has
 * to reproduce (modules/cork/bench/calls).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBundle } from '../lib/btl.mjs';
import { decode } from '../../modules/cork/src/decode/decoder.js';
import { formRegion } from '../../modules/cork/src/region.js';
import { emitBatch } from '../../modules/cork/src/runtime/emit-built.js';
import { flatLayout, inRun, ownLayout } from '../../modules/cork/src/runtime/layout.js';
import { profileForms } from '../../modules/cork/src/runtime/profile-forms.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { features } from '../../modules/cork/src/wasm/features.js';
import { bundleDir } from '../lib/common.mjs';

if (process.argv.includes('--calls'))
{
    // The calls' reader takes its own command line, as though it ran alone.
    const reader = new URL('./cork-calls.mjs', import.meta.url);
    process.argv = [process.argv[0], fileURLToPath(reader),
        ...process.argv.slice(2).filter(arg=>arg !== '--calls')];
    await import(reader.href);
    process.exit(process.exitCode ?? 0);
}

// This thread translates in a workspace of a run of its own (`emit/workspace.js`).
await placeTestWorkspace();

const args = process.argv.slice(2);
const flag = (/** @type {string} */ name, /** @type {string} */ fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const profile = JSON.parse(readFileSync(args[0], 'utf8'));
/** Each block's start, its executions, what it was entered by and its region's entry.
 * @type {[number, number, number, number][]} */
const blocks = profile.blocks ?? profile.blockCounts;
const bundleId = flag('--bundle', profile.bundle);
const top = Number(flag('--top', '30'));

const directory = bundleDir(bundleId);
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
// The entry image at its own preferred base, and any other image named as
// `--image gamex86.dll@0x5500000`: a DLL is placed where the run put it, which
// only the run knows (its report names the address).
const extra = args.flatMap((one, at)=>(one === '--image' ? [args[at + 1]] : []));
const opened = await openBundle(join(directory, manifest.bundle?.file ?? 'bundle.btl'));
/** @type {{ va: number, size: number, raw: number, bytes: Buffer }[]} */
const sections = [];
/** @param {string} path @param {number | null} base @param {boolean} [onDisk] */
const place = async(path, base, onDisk = false)=>{
    const bytes = onDisk ? readFileSync(path) : await opened.read(path);
    const pe = bytes.readUInt32LE(0x3c);
    if (bytes.readUInt16LE(pe + 24) !== 0x10b)
    {
        throw new Error(`cork-mix: ${path} is not a 32-bit image: not measured`);
    }
    const imageBase = base ?? bytes.readUInt32LE(pe + 52);
    const optional = bytes.readUInt16LE(pe + 20);
    for (let i = 0, at = pe + 24 + optional; i < bytes.readUInt16LE(pe + 6); i++, at += 40)
    {
        sections.push({ va: imageBase + bytes.readUInt32LE(at + 12),
            size: bytes.readUInt32LE(at + 16), raw: bytes.readUInt32LE(at + 20), bytes });
    }
};
await place(manifest.entry, null);
for (const one of extra)
{
    const [path, base] = one.split('@');
    await place(path, Number(base));
}
// An image from disk rather than the bundle, `--file path/clr.dll@0x2dea000`: a runtime a
// setup installed into the bottle is not in the bundle.
for (const one of args.flatMap((arg, at)=>(arg === '--file' ? [args[at + 1]] : [])))
{
    const [path, base] = one.split('@');
    await place(path, Number(base), true);
}
await opened.close();
/** @param {number} address */
const section = address=>sections.find(one=>address >= one.va && address < one.va + one.size);
/** What code outside the images reads as, so that no region runs on into it. */
const HALT = 0xf4;
/** @param {number} address */
const read = address=>{
    const one = section(address);
    return one ? one.bytes[one.raw + address - one.va] : HALT;
};

const counted = new Set(blocks.map(([address])=>address));
/** Runs of two and three forms in a row (`--runs`), by key. @type {Map<string, number>[]} */
const runs = [new Map(), new Map()];
/** Executions by form. @type {Map<string, number>} */
const mix = new Map();
let executed = 0;
let outside = 0;
for (const [address, count] of blocks)
{
    if (!section(address))
    {
        outside += count;
        continue;
    }
    /** @type {string[]} */
    const keys = [];
    for (let eip = address; ;)
    {
        const instruction = decode(read, eip);
        if ('refused' in instruction)
        {
            break;
        }
        const key = formOf(instruction);
        keys.push(key);
        mix.set(key, (mix.get(key) ?? 0) + count);
        executed += count;
        eip += instruction.length;
        if (/^(j|call|ret|loop|int|iret|hlt)/.test(instruction.op) || counted.has(eip))
        {
            break;
        }
    }
    for (const [n, map] of runs.entries())
    {
        for (let i = n + 1; i < keys.length; i++)
        {
            const run = keys.slice(i - n - 1, i + 1).join(' ; ');
            map.set(run, (map.get(run) ?? 0) + count);
        }
    }
}

/**
 * The regions formed again, the most executed first, until they hold this share of the
 * executions in the images.
 */
const PRICED_SHARE = 0.95;
/** Where a region is formed, as in a run whose memory is one: guest RAM, its place, executors. */
const RAM_BYTES = 2 ** 31;
const RUN = { at: 0x10000, bytes: RAM_BYTES };
/** @type {Map<number, number>} */
const executions = new Map();
/** @type {Map<number, number>} */
const byEntry = new Map();
let inside = 0;
for (const [address, count, , entry] of blocks)
{
    if (section(address))
    {
        executions.set(address, count);
        inside += count;
        if (entry !== undefined && section(entry))
        {
            byEntry.set(entry, (byEntry.get(entry) ?? 0) + count);
        }
    }
}
if (byEntry.size === 0)
{
    throw new Error('cork-mix: no counted block names a region in the images given:'
        + ' nothing to price (another image, `--image`, or a profile of an older run)');
}
/** @type {{ region: import('../../modules/cork/src/region.js').Region, entryTop: number,
 *     checked: boolean }[]} */
const jobs = [];
let held = 0;
for (const [entry, count] of [...byEntry].sort((one, two)=>two[1] - one[1]))
{
    if (held >= PRICED_SHARE * inside)
    {
        break;
    }
    held += count;
    jobs.push({ region: formRegion(read, entry, { records: true }), entryTop: 0, checked: false });
}
const layout = flatLayout(inRun(ownLayout({ ramSize: RAM_BYTES, ramBase: 0,
    stateAt: RAM_BYTES }), RUN));
const priced = profileForms(jobs.map(job=>job.region), executions, note=>emitBatch(jobs, layout,
    features(), { hash: true, trapPort: 0xff77, callReturn: true, looseStacks: true, flat: true,
        wide: true, expansion: note }), Infinity, formOf);
/** By form, the bytes an execution of it took. @type {Map<string, number>} */
const costOf = new Map(priced.forms.map(row=>[row.form, row.perInstruction]));
let weighted = 0;
for (const [key, count] of mix)
{
    weighted += count * (costOf.get(key) ?? 0);
}
const rows = [...mix].sort((one, two)=>two[1] * (costOf.get(two[0]) ?? 0)
    - one[1] * (costOf.get(one[0]) ?? 0));
const files = args.flatMap((one, at)=>(one === '--file'
    ? [args[at + 1].split(/[\\/]/).pop()] : []));
const images = [manifest.entry, ...extra, ...files].join(', ');
console.log(`${blocks.length} blocks, ${executed} instructions in ${images}`
    + `, ${outside} block executions outside them`);
console.log(`priced in ${jobs.length} regions formed again, which hold ${
    (100 * priced.executed / executed).toFixed(0)}% of them`);
console.log('share  cost-share  bytes/insn  form');
for (const [key, count] of rows.slice(0, top))
{
    const cost = costOf.get(key);
    console.log(`${(100 * count / executed).toFixed(1).padStart(5)}%`
        + `  ${cost === undefined ? 'not measured' : `${
            (100 * count * cost / weighted).toFixed(1).padStart(9)}%`}`
        + `  ${cost === undefined ? '' : cost.toFixed(0).padStart(10)}  ${key}`);
}

if (args.includes('--runs'))
{
    for (const [n, map] of runs.entries())
    {
        console.log(`\nruns of ${n + 2} forms in a row, a share of the instructions executed`);
        for (const [run, count] of [...map].sort((one, two)=>two[1] - one[1]).slice(0, top))
        {
            console.log(`${(100 * count / executed).toFixed(2).padStart(6)}%  ${run}`);
        }
    }
}

/**
 * An instruction's form: its operation and each operand's kind and width, a stack slot
 * (through esp or ebp) apart from other memory.
 *
 * @param {import('../../modules/cork/src/decode/decoder.js').Instruction} instruction
 */
function formOf(instruction){
    return `${instruction.op} ${instruction.operands.map(operand=>{
        switch (operand.kind)
        {
            case 'reg': return `r${operand.size * 8}`;
            case 'mem':
                return `${operand.base === 4 || operand.base === 5 ? 'stack' : 'm'}${
                    operand.size * 8}`;
            case 'imm': return 'i';
            default: return operand.kind;
        }
    }).join(',')}`;
}
