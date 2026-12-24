/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Is this tree's translator better than that one's: one command, a table and a verdict.
 *
 *     node tools/translator/translator-bench.mjs --stand DIR --base TREE [--new TREE]
 *         [--cork-base JSON] [--cork-new JSON] [--rows PATTERN] [--jobs N] [--time [LAUNCHES]]
 *         [--json FILE] [--stretch FILE]...
 *
 * DIR is what `translator-bench-setup.mjs` makes. The rows are whole programs at both widths,
 * from their start to their end, on the guest's own clock: the PE workloads of
 * `modules/cork/bench`, SQLite's speedtest1, a game's script frame in Lua and a scan of a text (`scan32`). A program whose
 * exit code or number of instructions differs between the trees is an error, not a figure.
 * Every count is `pe-count.mjs --windows whole`'s: machine instructions of an x86-64 host a
 * guest instruction, which one tree repeats to `FLOOR`, whatever else the machine does.
 *
 * Two questions, two verdicts. `code` is the guest's own translated code, which a program runs
 * for good. `start` is all the process does, V8's compiles too, in a program's first 300 million
 * instructions, where most of it is our JavaScript and V8's compilers at work on both. The line
 * under a row tells the whole of it by kind (`KINDS`): a program that goes on to new code does
 * the start's work all along, and a sum then says nothing of the code.
 *
 * `--stretch FILE` puts a recorded stretch of a run first in the table: a game's own code in its
 * level (`tools/run/game.mjs --stretch`), which no program here stands for. It has no time by
 * turns.
 *
 * `--time` adds a column of time, for what a count cannot see (branches, caches): the two trees
 * by turns (`by-turns.mjs`), 5 launches unless said, the arms changing places, and the base
 * against itself beside it. It wants a machine with a processor or two to spare, and runs after
 * the counts, one program at a time.
 *
 * The same tree as both, twice over, is how the floor was found.
 */

import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launch, median } from '../lib/by-turns.mjs';
import { isMain } from '../lib/common.mjs';
import { KINDS } from '../lib/qemu-count.mjs';
import { scanProgram } from '../fixtures/scan-program.mjs';

/** What one tree's counts part by between runs, as a share: under it a row is level. */
export const FLOOR = 0.0005;
/** What a time parts by between launches where the base says no more itself. */
const TIME_FLOOR = 0.01;
const APP = { memorySize: 2 ** 30 };
/** The texts `scan32` measures: some thousand million instructions. */
const SCAN_ROUNDS = 1_500_000;
const PE_COUNT = fileURLToPath(new URL('./pe-count.mjs', import.meta.url));

/** Each workload's iterations, a thousand million instructions or so of the guest's. */
const PE = { vm: 12, entities: 1000, math: 550, path: 1500, lz: 10, containers: 20, spread: 1200,
    api: 400 };

/**
 * @typedef {object} Row
 * @property {string} name
 * @property {string} [variant]  a PE benchmark's build
 * @property {string} [work]     and its workload
 * @property {string} [exe]      a program of the stand's
 * @property {string} [file]     beside it
 * @property {string} [stretch]  or a recorded stretch of a run, by its file
 * @property {(size: number) => string} args
 * @property {number} size       its iterations for a count
 * @property {boolean} [fixed]    it takes no iterations: it has no time by turns
 */

/** @type {Row[]} */
export const ROWS = [
    ...['x87', 'sse', 'x64'].flatMap(variant=>Object.entries(PE).map(([work, size])=>(
        { name: `${work}-${variant}`, variant, work, size,
            args: (/** @type {number} */ n)=>`${work} ${n}` }))),
    ...[32, 64].flatMap(bits=>[
        { name: `sqlite${bits}`, exe: `sqlite${bits}.exe`, size: 5,
            args: (/** @type {number} */ n)=>`--verify --size ${n} t.db` },
        { name: `lua-frame${bits}`, exe: `lua${bits}.exe`, file: 'frame.lua', size: 400,
            args: (/** @type {number} */ n)=>`frame.lua ${n}` }]),
    // A short loop of several blocks, bytes and a look-up: made here, so an older stand has it.
    { name: 'scan32', exe: 'scan32.exe', size: 1, fixed: true, args: ()=>'' },
];

/**
 * A stretch of a run as a row (`tools/run/game.mjs --stretch`).
 * @param {string} file @returns {Row}
 */
export const stretchRow = file=>({ name: basename(file, '.stretch'), stretch: resolve(file),
    size: 1, fixed: true, args: ()=>'' });

/** @typedef {import('../lib/qemu-count.mjs').Kinds & { code: number, all: number,
 *     left: number }} Part  `code` the guest's own, `all` all but V8's compiles */
/** @typedef {Part & { start: Part, rest: Part, regions: number, wasm: number, guest: number,
 *     exit: number }} Count  the whole, then its start and the rest */

/**
 * What a row's figures say of the new tree, by its count, its time if there is one, and both.
 *
 * @param {{ all: number, time?: number, itself?: number }} ratios  new over base
 * @returns {'level' | 'better' | 'worse' | 'count and time part'}
 */
export function verdictOf({ all, time, itself = 1 }){
    const side = (/** @type {number} */ ratio, /** @type {number} */ floor)=>(
        Math.abs(ratio - 1) <= floor ? 0 : Math.sign(ratio - 1));
    const count = side(all, FLOOR);
    const clock = time === undefined ? 0
        : side(time, Math.max(TIME_FLOOR, Math.abs(itself - 1)));
    if (count * clock < 0)
    {
        return 'count and time part';
    }
    const says = count || clock;
    return says === 0 ? 'level' : says < 0 ? 'better' : 'worse';
}

/** All the process does in a part, V8's compiles too. @param {Part} part */
const sumOf = part=>part.all + part.compile;

/** @param {number[]} ratios */
export const geomean = ratios=>Math.exp(ratios.reduce((sum, one)=>sum + Math.log(one), 0)
    / ratios.length);

/** @param {string[]} argv */
const optionsOf = argv=>{
    /** @param {string} name @param {string} [other] */
    const text = (name, other)=>{
        const at = argv.indexOf(name);
        return at < 0 || (argv[at + 1] ?? '--').startsWith('--') ? other : argv[at + 1];
    };
    const base = text('--base');
    const stand = text('--stand');
    if (base === undefined || stand === undefined)
    {
        console.error('usage: node tools/translator/translator-bench.mjs --stand DIR --base TREE'
            + ' [--new TREE] [--cork-base JSON] [--cork-new JSON] [--rows PATTERN] [--jobs N]'
            + ' [--time [LAUNCHES]] [--json FILE] [--stretch FILE]...');
        process.exit(2);
    }
    const here = fileURLToPath(new URL('../../', import.meta.url));
    return { stand: resolve(stand), json: text('--json'),
        arms: [{ root: resolve(base), cork: JSON.parse(text('--cork-base', '{}') ?? '') },
            { root: resolve(text('--new', here) ?? ''),
                cork: JSON.parse(text('--cork-new', '{}') ?? '') }],
        stretches: argv.flatMap((arg, at)=>(arg === '--stretch' ? [argv[at + 1]] : [])),
        rows: new RegExp(text('--rows', '') ?? ''),
        jobs: Number(text('--jobs', String(availableParallelism()))),
        launches: argv.includes('--time') ? Number(text('--time', '5')) : 0 };
};

/** @typedef {ReturnType<typeof optionsOf>} Options */
/** @param {Row} row @param {string} stand */
const exeOf = ({ exe, variant }, stand)=>(/** @type {string} */ root)=>(exe === undefined
    ? join(root, 'modules/cork/bench/bin', `bench-${variant}.exe`) : join(stand, 'programs', exe));

/** @typedef {{ root: string, cork: object }} Arm */
/** @param {Row} row @param {Arm} arm @param {string} stand @returns {Promise<Count>} */
async function countOf(row, { root, cork }, stand){
    const file = row.file === undefined ? [] : ['--file', join(stand, 'programs', row.file)];
    const { stdout } = await promisify(execFile)(process.execPath, [PE_COUNT, '--json',
        '--windows', 'whole', '--qemu', join(stand, 'qemu'), '--root', root, '--jobs', '1',
        '--cork', JSON.stringify(cork), '--app', JSON.stringify(APP),
        ...row.stretch !== undefined ? ['--stretch', row.stretch]
            : ['--exe', exeOf(row, stand)(root), '--args', row.args(row.size), ...file]],
    { maxBuffer: 1 << 26 });
    const [{ each, told }] = /** @type {any[]} */ (Object.values(
        JSON.parse(/** @type {string} */ (stdout.trim().split('\n').pop()))));
    const [start, rest] = each;
    if (rest === undefined)
    {
        throw new Error(`${row.name} on ${root} has no start apart: too short, or a tree`
            + ' without onRunMemory');
    }
    const [, begun] = told.at;
    const guest = told.at.at(-1);
    const whole = (/** @type {keyof Part} */ field)=>(start[field] * begun
        + rest[field] * (guest - begun)) / guest;
    const parts = /** @type {Part} */ (Object.fromEntries((/** @type {(keyof Part)[]} */ (
        ['code', 'all', 'left', ...KINDS])).map(field=>[field, whole(field)])));
    return { ...parts, start, rest, regions: told.regions, wasm: told.wasm, guest,
        exit: told.exit };
}

/**
 * Every row's counts, one an arm.
 *
 * @param {Row[]} rows @param {{ arms: Arm[], stand: string, jobs: number }} options
 */
export async function countAll(rows, { arms, stand, jobs }){
    /** @type {Map<string, Count[]>} */
    const table = new Map(rows.map(row=>[row.name, []]));
    // The last rows are the longest: begun first, they do not end alone.
    const work = rows.toReversed().flatMap(row=>arms.map((arm, at)=>({ row, arm, at })));
    const one = async()=>{
        for (let next = work.shift(); next !== undefined; next = work.shift())
        {
            const { row, arm, at } = next;
            /** @type {Count[]} */ (table.get(row.name))[at] = await countOf(row, arm, stand);
            process.stderr.write(`\r${work.length} counts to begin   `);
        }
    };
    await Promise.all(Array.from({ length: jobs }, one));
    process.stderr.write('\r');
    return table;
}

/** Stretches before a launch's pairs are taken, and the pairs. */
const STRETCHES = { settle: 10, pairs: 40 };

/**
 * New over base by turns, the median of the launches, and the base over itself.
 *
 * @param {Row} row @param {Options} options
 */
async function timed(row, { arms: [base, changed], stand, launches }){
    const program = { exe: exeOf(row, stand), args: row.args(row.size * 40), app: APP,
        ...row.file === undefined ? {} : { file: join(stand, 'programs', row.file) } };
    /** @type {number[]} */
    const times = [];
    /** @type {number[]} */
    const itself = [];
    for (let k = 0; k < launches; k++)
    {
        const swapped = k % 2 === 1;
        const ratio = await launch(swapped ? changed : base, swapped ? base : changed, program,
            STRETCHES);
        times.push(swapped ? 1 / ratio : ratio);
        const same = await launch(base, base, program, STRETCHES);
        itself.push(swapped ? 1 / same : same);
    }
    return { time: median(times), times, itself: median(itself), selves: itself };
}

/** @param {number} value */
const three = value=>value.toFixed(3);

if (isMain(import.meta.url))
{
    const options = optionsOf(process.argv.slice(2));
    const missing = [join('qemu', 'qemu-x86_64'), join('programs', 'frame.lua')]
        .filter(name=>!existsSync(join(options.stand, name)));
    if (missing.length > 0)
    {
        throw new Error(`not measured: ${options.stand} has no ${missing.join(' and no ')}`
            + ' (translator-bench-setup.mjs makes them)');
    }
    writeFileSync(join(options.stand, 'programs', 'scan32.exe'),
        scanProgram({ rounds: SCAN_ROUNDS }));
    const rows = [...options.stretches.map(stretchRow), ...ROWS]
        .filter(({ name })=>options.rows.test(name));
    const counts = await countAll(rows, options);
    const [base, changed] = options.arms;
    console.log(`base ${base.root} ${JSON.stringify(base.cork)}\nnew  ${changed.root} ${
        JSON.stringify(changed.cork)}\nnode ${process.version}, whole programs, machine`
        + ' instructions a guest instruction. code: the guest\'s own translated code; start: all'
        + ' the process does in the first 300 million instructions; whole: in all of them; exits a'
        + ' million, regions, KB of wasm made. Under a row the whole by kind.\n');
    const ratio = 'n/b'.padStart(6);
    console.log(`${'program'.padEnd(15)}${['code', 'start', 'whole'].map(part=>part.padStart(14)
        + ratio).join('')}${'exits'.padStart(12)}${'regions'.padStart(11)}${
        'wasm KB'.padStart(13)}${
        options.launches > 0 ? '    time  itself' : ''}  code, start`);
    /** @type {Record<string, object>} */
    const told = {};
    const verdicts = { code: /** @type {string[]} */ ([]), start: /** @type {string[]} */ ([]) };
    /** @type {{ bits: number, code: number, start: number, time?: number }[]} */
    const ratios = [];
    for (const row of rows)
    {
        const [was, is] = /** @type {Count[]} */ (counts.get(row.name));
        if (was.exit !== is.exit || Math.abs(is.guest / was.guest - 1) > 0.001)
        {
            throw new Error(`${row.name}: the trees did other work: exit ${was.exit} and ${
                is.exit}, ${was.guest} and ${is.guest} instructions`);
        }
        const clock = options.launches > 0 && row.fixed !== true
            ? await timed(row, options) : {};
        const code = is.code / was.code;
        const start = sumOf(is.start) / sumOf(was.start);
        const verdict = { code: verdictOf({ all: code, ...clock }),
            start: verdictOf({ all: start }) };
        verdicts.code.push(verdict.code);
        verdicts.start.push(verdict.start);
        ratios.push({ bits: /64$/.test(row.name) ? 64 : 32, code, start,
            ...'time' in clock ? { time: clock.time } : {} });
        told[row.name] = { base: was, new: is, ...clock, verdict };
        const pair = (/** @type {number} */ a, /** @type {number} */ b,
            /** @type {number} */ digits, /** @type {number} */ width)=>
            `${a.toFixed(digits)} ${b.toFixed(digits)}`.padStart(width);
        const parts = [[was.code, is.code], [sumOf(was.start), sumOf(is.start)],
            [sumOf(was), sumOf(is)]].map(([a, b])=>
            pair(a, b, 2, 14) + three(b / a).padStart(6)).join('');
        console.log(`${row.name.padEnd(15)}${parts}${pair(was.left, is.left, 1, 12)}${
            pair(was.regions, is.regions, 0, 11)}${
            pair(was.wasm / 1024, is.wasm / 1024, 0, 13)}${
            'time' in clock ? three(clock.time).padStart(8) + three(clock.itself).padStart(8) : ''
        }  ${verdict.code}, ${verdict.start}`);
        console.log(`    ${KINDS.map(kind=>`${kind} ${pair(was[kind], is[kind], 2, 0)}`)
            .join(', ')}`);
    }
    for (const bits of [32, 64])
    {
        const those = ratios.filter(one=>one.bits === bits);
        if (those.length > 0)
        {
            const clocks = those.flatMap(({ time })=>(time === undefined ? [] : [time]));
            console.log(`${`${bits}-bit, geomean`.padEnd(29)}${
                three(geomean(those.map(({ code })=>code))).padStart(6)}${
                three(geomean(those.map(({ start })=>start))).padStart(20)}${clocks.length > 0
                ? `   time ${three(geomean(clocks))}` : ''}`);
        }
    }
    for (const [of, said] of Object.entries(verdicts))
    {
        console.log(`${of}: ${[...new Set(said)].map(verdict=>
            `${said.filter(one=>one === verdict).length} ${verdict}`).join(', ')}`);
    }
    if (options.json !== undefined)
    {
        writeFileSync(options.json, `${JSON.stringify({ arms: options.arms, node: process.version,
            rows: told }, null, 1)}\n`);
    }
}
