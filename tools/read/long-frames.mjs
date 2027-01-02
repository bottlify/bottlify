#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the program was in through every long frame and every long slice, by name: a browser
 * run's own profiles (`game.mjs --cpu-profile`) cut at the frames the
 * profiler recorded and at the slices the scheduler told of (`--journal kernel.slice=debug`),
 * each sample given to one activity by its stack (`activityOf`), summed over the run.
 *
 *   node tools/read/long-frames.mjs <report base> [--frame 15] [--from S] [--to S]
 *       [--top 14] [--worst 12] [--json]
 *
 * The report base is `tools/run/reports/game-<stamp>`: its `-cpu-N.cpuprofile` files,
 * `-frames.json` and `-journal.txt`. `--from` and `--to` are
 * seconds since the first frame, to read a load apart from play.
 *
 * Where the program's thread runs on an executor it is that one's profile that is cut, and where
 * it waits, the engine's thread and then the graphics worker say for what (`along`). Where these
 * three sleep too, somebody not read here may be at work: the browser's GPU process, a translator,
 * a file's reader, or nobody, the program waiting for a time. What the program waited for is in
 * the report's `slowFrames` by name. On a fake GPU the card's own work is in no name.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isMain, option } from '../lib/common.mjs';

/**
 * What a function's file is the work of, from the first of a sample's frames, innermost out,
 * that has a row here. A helper's file has none (the decoder and the operations' meanings serve
 * the translator and the interpreter alike): its caller says whose work it did.
 *
 * @type {[RegExp, string][]}
 */
const WORK = [
    [/\/cork\/src\/region(-[a-z0-9-]+)?\.js$/, 'translator: forming'],
    [/\/cork\/src\/runtime\/(forming|first-[a-z]+|summary|claims|copies|hot-waits)\.js/,
        'translator: forming'],
    [/\/cork\/src\/(emit|wasm)\//, 'translator: emitting'],
    [/\/cork\/src\/runtime\/(emit-built|translated-once)\.js/, 'translator: emitting'],
    [/\/cork\/src\/runtime\/(relink|cut-module|stored-functions)\.js/, 'translator: relinking'],
    [/\/cork\/src\/runtime\/(store|cache|stored-blocks|shared-code|shared-modules)\.js/,
        'translator: store'],
    [/\/cork\/src\/runtime\/(modules|module-[a-z]+|weak-instances|compiled-ahead)\.js/,
        'translator: modules'],
    [/\/cork\/src\/runtime\/(code-writes|code-granules|transfer-checks|pages|word-runs)\.js/,
        'translator: code written'],
    [/\/cork\/src\/runtime\/(translators?|translator-loans|batch-[a-z]+|publish|regions?[a-z-]*)\.js/,
        'translator: publishing'],
    [/\/cork\/src\/interp[^/]*\.js/, 'guest: interpreted'],
];

/** The frames' store, which puts pages of the program's memory out and brings them back. */
const PAGING = /\/cellar\/src\/(frames|pages|frame-table|laid-image|page-file)\.js/;

const TRANSLATED = 'guest: translated';

/** The engine's own functions that sleep, or the browser's they sleep in. */
const SLEEPS = /^(sleep|sleepFor|wait|waitFor|waitWords|waitWhile|spin)$/;
/** The engine's loop, from the controller to the translator's turn: whose own time names nothing. */
const LOOP = new RegExp('/(process/controller|kernel/internal/threads|cpu/internal/cork-host'
    + '|cork/src/runtime/runtime)[.]js$');
/** Frames between a wait and whoever waits: the primitives' own files. */
const WAIT_FILES = /\/cellar\//;

/**
 * @typedef {{ name: string, url: string }} Frame  one of a sample's functions
 */

/** @param {Frame} frame */
const isWasm = frame=>frame.url.startsWith('wasm://');
/** A file's name with no path. @param {Frame} frame */
const fileOf = frame=>frame.url.split('/').pop()?.split('?')[0] ?? '';
/** @param {Frame} frame */
const named = frame=>`${frame.name || '(anonymous)'} ${fileOf(frame)}`.trim();

/**
 * The one activity a sample is counted under, from its stack innermost first. A browser's own
 * state first (a collection, no work); then a wait, by who waits; a module's instantiation; the
 * translator's stage; a page of the program's memory brought back; guest code, translated or
 * interpreted; the host call it was in, by its handler; and what the engine's loop called between.
 *
 * @param {Frame[]} stack
 * @returns {string}
 */
export function activityOf(stack){
    const leaf = stack[0] ?? { name: '(program)', url: '' };
    if (leaf.name === '(garbage collector)')
    {
        return 'collection';
    }
    if (leaf.name === '(idle)')
    {
        return 'event loop: idle';
    }
    if (leaf.name === '(program)')
    {
        return 'browser: no function of ours';
    }
    const asleep = stack.findIndex(frame=>SLEEPS.test(frame.name));
    if (asleep >= 0 && !stack.slice(0, asleep).some(isWasm))
    {
        const waiter = stack.slice(asleep).find(frame=>
            !WAIT_FILES.test(frame.url) && !SLEEPS.test(frame.name) && frame.url !== '');
        return `wait: ${waiter ? named(waiter) : named(leaf)}`;
    }
    for (let at = 0; at < stack.length; at++)
    {
        const frame = stack[at];
        if (isWasm(frame))
        {
            // A translated module's helpers have no name; the interpreter's functions do.
            return !/interp/.test(frame.url) && /^(r[0-9a-f]{8}|wasm-function\[)/.test(frame.name)
                ? TRANSLATED : 'guest: interpreted';
        }
        if (/^(WebAssembly\.)?(Module|Instance|instantiate|compile)$/.test(frame.name))
        {
            return `translator: ${/module|compile/i.test(frame.name) ? 'compiling' : 'instantiating'}`;
        }
        // The call into a region lies among the emitter's files, and emits nothing.
        if (frame.name === 'enterRegion')
        {
            return 'engine: entering translated code';
        }
        if (PAGING.test(frame.url) || frame.name === 'faultIn')
        {
            return `paging: ${stack.some(one=>one.name === 'makeRoom')
                ? 'making room for a page' : 'bringing a page back'}`;
        }
        const work = WORK.find(([file])=>file.test(frame.url));
        if (work)
        {
            return work[1];
        }
        if (frame.name === 'cross' || frame.name === 'trap')
        {
            // The handler is what the dispatcher called: the frame inside its own file's last.
            // Many are named `handler`, `table.<computed>` or not at all: what it called says.
            const inside = stack.slice(0, at).filter(one=>!/\/bridge\//.test(one.url)
                && one.url !== '' && !isWasm(one)).reverse();
            const handler = inside.find(one=>!/^(handler|\(anonymous\)|)$|[<.]/.test(one.name))
                ?? inside[0];
            return `host call: ${handler ? named(handler) : 'the bridge'}`;
        }
    }
    // What the loop called, not the helper deep in it.
    const called = stack.filter(frame=>frame.url !== '');
    const loop = called.findIndex(frame=>LOOP.test(frame.url));
    const outer = loop > 0 ? called[loop - 1] : loop === 0 ? null : called[called.length - 1];
    return `engine: ${outer ? named(outer) : 'the loop itself'}`;
}

/**
 * A profile's samples on the clock the frames and the journal are written by, each with its
 * activity; why not, where the two clocks cannot be laid together.
 *
 * @param {any} profile  Profiler's Profile, with the anchor `tools/lib/profile.mjs` sets
 * @returns {{ at: Float64Array, ms: Float64Array, activity: string[] } | string}
 */
export function timeline(profile){
    /** @type {Map<number, any>} */
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const parent = new Map();
    for (const node of profile.nodes)
    {
        for (const child of node.children ?? [])
        {
            parent.set(child, node.id);
        }
    }
    const count = profile.samples.length;
    const micros = new Float64Array(count);
    let clock = profile.startTime;
    let anchor = -1;
    for (let i = 0; i < count; i++)
    {
        clock += profile.timeDeltas[i] ?? 0;
        micros[i] = clock;
        if (anchor < 0
            && nodes.get(profile.samples[i]).callFrame.functionName === '__bottlifyAnchor__')
        {
            anchor = i;
        }
    }
    if (typeof profile.bottlifyAnchor !== 'number' || anchor < 0)
    {
        return 'the profile has no anchor to lay the frames over it by';
    }
    const offset = micros[anchor] - profile.bottlifyAnchor * 1000;
    /** @type {Map<number, string>} */
    const activities = new Map();
    /** @param {number} id */
    const activityAt = id=>{
        let known = activities.get(id);
        if (known === undefined)
        {
            /** @type {Frame[]} */
            const stack = [];
            for (let at = /** @type {number | undefined} */ (id);
                at !== undefined && parent.has(at); at = parent.get(at))
            {
                const { functionName, url } = nodes.get(at).callFrame;
                stack.push({ name: functionName, url });
            }
            known = activityOf(stack);
            activities.set(id, known);
        }
        return known;
    };
    // A browser compiles a wasm function at its first call and says so nowhere: the samples
    // from a region's first one on, until another function's, are told apart.
    const met = new Set();
    let first = '';
    const activity = profile.samples.map((/** @type {number} */ id)=>{
        const known = activityAt(id);
        if (known !== TRANSLATED)
        {
            first = '';
            return known;
        }
        const { url, functionName } = nodes.get(id).callFrame;
        const region = `${url} ${functionName}`;
        first = !met.has(region) || first === region ? region : '';
        met.add(region);
        return first === region ? `${TRANSLATED}, a function's first run` : known;
    });
    return {
        at: micros.map(at=>(at - offset) / 1000),
        // A sample stands for the time to the next one.
        ms: micros.map((at, i)=>(i + 1 < count ? (micros[i + 1] - at) / 1000 : 0)),
        activity,
    };
}

/** What a thread does while another works for it. */
const ASLEEP = /^(wait: |event loop: idle)/;

/** None of the three threads read was at work: of others' nothing is known here. */
const UNSEEN = 'the program waits: no thread seen here at work';

/**
 * The program's thread followed over the others: where it runs, its own line; where it waits,
 * what the engine's thread did then; and where that slept too, whether the graphics worker was
 * at work. With no line of the engine's beside it, the thread's own.
 *
 * @template {{ at: Float64Array, ms: Float64Array, activity: string[] }} L
 * @param {L} program @param {L | null} engine @param {L | null} graphics
 * @returns {L}
 */
export function along(program, engine, graphics){
    if (engine === null)
    {
        return program;
    }
    /** @type {number[]} */
    const at = [];
    /** @type {string[]} */
    const activity = [];
    /** @param {number} from @param {string} name */
    const put = (from, name)=>{
        if (activity[activity.length - 1] !== name)
        {
            at.push(from);
            activity.push(name);
        }
    };
    /** The sample of a line that a time falls in, looked for from the last one on. @param {L | null} line */
    const reader = line=>{
        let next = 0;
        return (/** @type {number} */ time)=>{
            if (line === null)
            {
                return { name: 'event loop: idle', until: Infinity };
            }
            while (next < line.at.length && line.at[next] <= time)
            {
                next++;
            }
            return { name: line.activity[next - 1] ?? 'event loop: idle',
                until: line.at[next] ?? Infinity };
        };
    };
    const engineAt = reader(engine);
    const graphicsAt = reader(graphics);
    for (let i = 0; i < program.at.length; i++)
    {
        const own = program.activity[i];
        const end = program.at[i] + program.ms[i];
        if (!ASLEEP.test(own))
        {
            put(program.at[i], own);
            continue;
        }
        for (let time = program.at[i]; time < end;)
        {
            const asked = engineAt(time);
            const drawn = graphicsAt(time);
            put(time, !ASLEEP.test(asked.name) ? `the engine's thread, asked: ${asked.name}`
                : !ASLEEP.test(drawn.name) ? 'the program waits: graphics at work'
                    : /waitForAnswer/.test(own) ? 'the program waits: an answer on its way'
                        : UNSEEN);
            time = Math.min(asked.until, drawn.until, end);
        }
    }
    const last = program.at.length - 1;
    const end = last < 0 ? 0 : program.at[last] + program.ms[last];
    return /** @type {L} */ ({ at: Float64Array.from(at), activity,
        ms: Float64Array.from(at, (from, k)=>(at[k + 1] ?? end) - from) });
}

/**
 * Which thread of a run a profile is of, by the functions it ran.
 *
 * @param {any} profile
 * @returns {'engine' | 'program' | 'graphics' | 'other'}
 */
export function threadOf(profile){
    /** @param {RegExp} url @param {string} [name] */
    const ran = (url, name)=>profile.nodes.some((/** @type {any} */ { callFrame })=>
        url.test(callFrame.url) && (name === undefined || callFrame.functionName === name));
    return ran(/\/kernel\/internal\/threads\.js$/, 'runOnce') ? 'engine'
        : ran(/\/executor\.worker\.js/) ? 'program'
            : ran(/\/graphics\/remote\/(ring|replay)\.js/) ? 'graphics' : 'other';
}

/**
 * Of the frames of `bound` ms and more, those whose instructions grew with their time, by three
 * quarters of it at least: the program did more in them, and nothing ran slower. Null, not
 * measured, where the frames carry no instructions.
 *
 * @param {{ ms: number, notes?: Record<string, number> }[]} frames @param {number} bound
 */
export function moreDone(frames, bound){
    const short = frames.filter(one=>one.ms < bound);
    /** @param {(one: { ms: number, notes?: Record<string, number> }) => number} of */
    const mean = of=>short.reduce((sum, one)=>sum + of(one), 0) / Math.max(1, short.length);
    const [ms, instructions] = [mean(one=>one.ms), mean(one=>one.notes?.instructions ?? 0)];
    if (instructions === 0)
    {
        return null;
    }
    const long = frames.filter(one=>one.ms >= bound);
    return { long: long.length, more: long.filter(one=>
        (one.notes?.instructions ?? 0) / instructions >= 0.75 * one.ms / ms).length };
}

/**
 * The time of one stretch of the thread by activity, heaviest first; a sample across its edge
 * counts by the part inside.
 *
 * @param {{ at: Float64Array, ms: Float64Array, activity: string[] }} line
 * @param {number} from @param {number} to  ms, on the frames' clock
 * @returns {[string, number][]}
 */
export function during(line, from, to){
    let low = 0;
    let high = line.at.length;
    while (low < high)
    {
        const middle = (low + high) >> 1;
        if (line.at[middle] + line.ms[middle] <= from)
        {
            low = middle + 1;
        }
        else
        {
            high = middle;
        }
    }
    /** @type {Map<string, number>} */
    const by = new Map();
    for (let i = low; i < line.at.length && line.at[i] < to; i++)
    {
        const inside = Math.min(to, line.at[i] + line.ms[i]) - Math.max(from, line.at[i]);
        if (inside > 0)
        {
            by.set(line.activity[i], (by.get(line.activity[i]) ?? 0) + inside);
        }
    }
    return [...by].sort((one, two)=>two[1] - one[1]);
}

/**
 * The slices the scheduler told of, from a run's journal (`kernel.slice`): the record's time is
 * the slice's end.
 *
 * @param {string} journal
 */
export function slicesOf(journal){
    const line = /^([\d.]+) \S+ kernel\.slice (.*) held (\d+) us, (\d+) instructions from ([\da-f]+)/gm;
    return [...journal.matchAll(line)].map(([, end, thread, held, instructions, from])=>({
        startedAt: Number(end) - Number(held) / 1000, ms: Number(held) / 1000, thread,
        instructions: Number(instructions), from }));
}

/**
 * @typedef {{ startedAt: number, ms: number, by: [string, number][] }} Stretch
 * @typedef {{ name: string, ms: number, each: number, ordinary: number, first: number }} Row
 *     An activity over the long stretches: its ms in all, a stretch, an ordinary stretch (of
 *     those under the bound), and in how many long ones it was the most of what is extra.
 */

/**
 * The long stretches of a kind summed by activity. What a long one has beyond an ordinary one
 * is what made it long, so its first cause is read against that.
 *
 * @param {{ at: Float64Array, ms: Float64Array, activity: string[] }} line
 * @param {{ startedAt: number, ms: number }[]} all @param {number} bound
 * @returns {{ long: Stretch[], count: number, rows: Row[] }}
 */
export function summed(line, all, bound){
    const cut = all.map(one=>({ ...one, by: during(line, one.startedAt, one.startedAt + one.ms) }));
    const long = cut.filter(one=>one.ms >= bound);
    /** @param {Stretch[]} some */
    const total = some=>{
        /** @type {Map<string, number>} */
        const by = new Map();
        for (const [name, ms] of some.flatMap(one=>one.by))
        {
            by.set(name, (by.get(name) ?? 0) + ms);
        }
        return by;
    };
    const ordinary = total(cut.filter(one=>one.ms < bound));
    const short = Math.max(1, cut.length - long.length);
    /** @type {Map<string, number>} */
    const firsts = new Map();
    for (const one of long)
    {
        const [first] = one.by.map(([name, ms])=>/** @type {[string, number]} */ (
            [name, ms - (ordinary.get(name) ?? 0) / short])).sort((a, b)=>b[1] - a[1]);
        if (first)
        {
            firsts.set(first[0], (firsts.get(first[0]) ?? 0) + 1);
        }
    }
    const rows = [...total(long)].map(([name, ms])=>({ name, ms, each: ms / long.length,
        ordinary: (ordinary.get(name) ?? 0) / short, first: firsts.get(name) ?? 0 }))
        .sort((one, two)=>two.ms - one.ms);
    return { long, count: cut.length, rows };
}

/** @param {string} what @param {ReturnType<typeof summed>} of @param {number} bound
 * @param {{ top: number, worst: number, began: number }} options */
function described(what, of, bound, { top, worst, began }){
    const { long, count, rows } = of;
    const ms = long.reduce((sum, one)=>sum + one.ms, 0);
    const lines = [`${what} of ${bound} ms and more: ${long.length}${
        what === 'frames' ? ` of ${count}` : ''}, ${ms.toFixed(0)} ms in all`];
    if (long.length === 0)
    {
        return lines;
    }
    lines.push(`      ms  a long one${what === 'frames' ? '  an ordinary' : ''}  first in`);
    for (const row of rows.slice(0, top))
    {
        lines.push(`${row.ms.toFixed(0).padStart(8)}  ${row.each.toFixed(2).padStart(10)}${
            what === 'frames' ? `  ${row.ordinary.toFixed(2).padStart(11)}` : ''}  ${
            String(row.first).padStart(8)}  ${row.name}`);
    }
    lines.push(`the longest ${what}: seconds since the first frame, ms, what it was in`);
    for (const one of [...long].sort((a, b)=>b.ms - a.ms).slice(0, worst))
    {
        lines.push(`  ${((one.startedAt - began) / 1000).toFixed(2).padStart(8)}  ${
            one.ms.toFixed(1).padStart(7)}  ${one.by.slice(0, 4)
            .map(([name, spent])=>`${name} ${spent.toFixed(1)}`).join('; ')}`);
    }
    return lines;
}

/**
 * A report's profiles by thread. Of several executors the busiest one is the program's: its main
 * thread stays on one.
 *
 * @param {string} base
 */
function profilesOf(base){
    const name = `${basename(base)}-cpu-`;
    /** @type {Partial<Record<ReturnType<typeof threadOf>, { line: ReturnType<typeof timeline>,
     *     guest: number }>>} */
    const found = {};
    for (const file of readdirSync(dirname(base)).filter(one=>one.startsWith(name)).sort())
    {
        const profile = JSON.parse(readFileSync(join(dirname(base), file), 'utf8'));
        const thread = threadOf(profile);
        const line = timeline(profile);
        const guest = typeof line === 'string' ? 0
            : line.activity.filter(one=>one.startsWith('guest: ')).length;
        if (guest >= (found[thread]?.guest ?? 0))
        {
            found[thread] = { line, guest };
        }
    }
    return found;
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const base = argv[0]?.replace(/\.txt$/, '');
    if (!base || base.startsWith('--'))
    {
        console.error('usage: long-frames.mjs <reports/game-STAMP> [--frame 15] [--from S] [--to S]'
            + ' [--top 14] [--worst 12] [--json]');
        process.exit(2);
    }
    const { engine, program, graphics } = profilesOf(base);
    /** @param {typeof engine} of */
    const lineOf = of=>(of && typeof of.line !== 'string' ? of.line : null);
    // The program's main thread runs on the engine's, or on an executor.
    const apart = (program?.guest ?? 0) > (engine?.guest ?? 0) ? lineOf(program) : null;
    const own = engine?.line
        ?? 'no profile of the scheduler\'s thread beside the report (--cpu-profile)';
    const line = apart ? along(apart, lineOf(engine), lineOf(graphics)) : own;
    if (typeof line === 'string' || !existsSync(`${base}-frames.json`))
    {
        console.error(`not measured: ${typeof line === 'string' ? line
            : 'no -frames.json beside the report: no frame was presented'}`);
        process.exit(1);
    }
    const frames = JSON.parse(readFileSync(`${base}-frames.json`, 'utf8'));
    const began = frames[0].startedAt;
    const from = Math.max(began + Number(option(argv, '--from', '0')) * 1000, line.at[0]);
    const to = Math.min(began + Number(option(argv, '--to', 'Infinity')) * 1000,
        line.at[line.at.length - 1]);
    /** @param {{ startedAt: number, ms: number }} one */
    const seen = one=>one.startedAt >= from && one.startedAt + one.ms <= to;
    const bound = Number(option(argv, '--frame', '15'));
    const ofFrames = summed(line, frames.filter(seen), bound);
    const more = moreDone(frames.filter(seen), bound);
    const journal = `${base}-journal.txt`;
    const ofSlices = existsSync(journal)
        ? summed(line, slicesOf(readFileSync(journal, 'utf8')).filter(seen), 0) : null;
    if (argv.includes('--json'))
    {
        console.log(JSON.stringify({ frames: ofFrames, more, slices: ofSlices }));
        process.exit(0);
    }
    const options = { top: Number(option(argv, '--top', '14')),
        worst: Number(option(argv, '--worst', '12')), began };
    console.log(`${((from - began) / 1000).toFixed(1)} to ${((to - began) / 1000).toFixed(1)} s`
        + ` since the first frame, ${apart ? 'the program\'s thread and who it waits for'
            : 'the engine\'s thread'}`);
    described('frames', ofFrames, bound, options).forEach(one=>console.log(one));
    console.log(more ? `the program did more in ${more.more} of the ${more.long}: its instructions`
        + ' grew with the time' : 'whether the program did more: not measured');
    console.log('');
    (ofSlices ? described('slices', ofSlices, 5, options)
        : ['slices: not measured, no journal (--journal kernel.slice=debug)'])
        .forEach(one=>console.log(one));
}
