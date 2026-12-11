#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which functions reach the host in each frame: a call log (`game.mjs --log
 * FILE --log-times`) cut into frames at the presenting call, every frame on a
 * line with each function that crossed and how often. A function a guest
 * routine or a command ring answers never reaches the host, so it is never in
 * the log; two logs of one scene (two builds) compared frame by frame say
 * which functions one build sends to the host and the other keeps in the guest.
 *
 *   node tools/read/frame-calls.mjs <log> [--skip S] [--seconds S] [--image REGEX]
 *   node tools/read/frame-calls.mjs diff <base-log> <log> [--skip S] [--seconds S] [--image REGEX]
 *
 * A frame is the calls after one present up to and with the next: a Direct3D
 * or DXGI `Present`/`PresentEx`/`Present1`, a DirectDraw `Flip`, an OpenGL
 * `SwapBuffers`/`wglSwapBuffers`/`wglSwapLayerBuffers`. The calls before the
 * first present are no frame. `--skip` and `--seconds` keep a window counted
 * from the first present (they need `--log-times`); `--image` keeps only the
 * lines of the processes whose image matches. A COM method is named by its
 * interface where the engine's source declares that interface's IID.
 *
 * A window of play without the load before it: run with `--log FILE
 * --log-times --control PORT`, ask `/eval?js=window.__bottlify__.clearLog()`
 * once the scene is reached (the `--log-lines` cap counts again from there),
 * and `/stop` after the window.
 */

import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { isMain, number, option, REPO_ROOT } from '../lib/common.mjs';

/**
 * @typedef {{ index: number, at: number | null, ms: number | null,
 *     calls: Map<string, number> }} Frame
 * @typedef {{ time: number | null, who: string, name: string }} Call
 * @typedef {{ frames: Frame[], counts: number[], total: number }} Crossing
 */

// `[ms ]image#pid/thread  0xfrom  NAME(args) = result`, as harness.js formatCall writes it.
const CALL = /^(?:(\d+(?:\.\d+)?) )?(?:(.+?#[0-9a-f]+(?:\/\S+)?) {2})?0x[0-9a-f]+ {2}([^(\s]+)\(/;

/**
 * One line of a call log, or null for a line that is not a call (a hook's answer) or
 * a call's parking: a call that waited is logged `= waiting` when parked and again
 * with its answer, and is one call, read at its answer.
 *
 * @param {string} line
 * @returns {Call | null}
 */
export function parseCall(line){
    if (line.endsWith(' = waiting'))
    {
        return null;
    }
    const match = CALL.exec(line);
    return match
        ? { time: match[1] === undefined ? null : Number(match[1]), who: match[2] ?? '',
            name: match[3] }
        : null;
}

/**
 * Whether a call shows a frame: the one rule for every graphics API.
 *
 * @param {string} name
 */
export function isPresent(name){
    const at = name.lastIndexOf('::');
    if (at >= 0)
    {
        return /^(Present|PresentEx|Present1|Flip)$/.test(name.slice(at + 2));
    }
    return /^(wgl)?SwapBuffers$|^wglSwapLayerBuffers$/.test(name.slice(name.lastIndexOf('!') + 1));
}

/**
 * The interfaces the engine declares, by IID: a COM method is logged under
 * its interface's IID, and named here by the `IID_<name>` constant the
 * engine's own source declares for it.
 *
 * @param {string} [root] the source tree to read
 * @returns {Map<string, string>}
 */
export function interfaceNames(root = join(REPO_ROOT, 'modules/core/src')){
    /** @type {Map<string, string>} */
    const names = new Map();
    const declared = /\bIID_(\w+)\s*=\s*'(\{[0-9A-Fa-f-]{36}\})'/g;
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }))
    {
        if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.includes('.test.'))
        {
            const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
            for (const [, name, iid] of text.matchAll(declared))
            {
                names.set(iid.toUpperCase(), name);
            }
        }
    }
    return names;
}

/**
 * A call's name with its interface's IID replaced by the interface's name.
 *
 * @param {string} name @param {Map<string, string>} interfaces
 */
export function readableName(name, interfaces){
    const match = /^(\{[0-9A-Fa-f-]{36}\})::/.exec(name);
    const known = match ? interfaces.get(match[1].toUpperCase()) : undefined;
    return known ? known + name.slice(match?.[1].length) : name;
}

/**
 * The frames of a stream of log lines.
 *
 * @param {Iterable<string> | AsyncIterable<string>} lines
 * @param {{ skip?: number, seconds?: number, image?: RegExp | null,
 *     interfaces?: Map<string, string> }} [window]
 * @returns {Promise<Frame[]>}
 */
export async function framesOf(lines, window = {}){
    const { skip = 0, seconds = Infinity, image = null, interfaces = new Map() } = window;
    /** @type {Frame[]} */
    const frames = [];
    /** @type {Map<string, number> | null} */
    let current = null;
    /** @type {number | null} */
    let first = null;
    /** @type {number | null} */
    let previous = null;
    let index = 0;
    const timed = skip > 0 || seconds < Infinity;
    for await (const line of lines)
    {
        const call = parseCall(line);
        if (!call || (image && !image.test(call.who)))
        {
            continue;
        }
        if (timed && call.time === null)
        {
            throw new Error('--skip and --seconds need a log written with --log-times');
        }
        if (current)
        {
            const name = readableName(call.name, interfaces);
            current.set(name, (current.get(name) ?? 0) + 1);
        }
        if (!isPresent(call.name))
        {
            continue;
        }
        if (current)
        {
            index++;
            const at = call.time === null || first === null ? null : call.time - first;
            const inWindow = at === null || (at >= skip * 1000 && at <= (skip + seconds) * 1000);
            if (inWindow)
            {
                frames.push({ index, at, ms: call.time === null || previous === null ? null
                    : call.time - previous, calls: current });
            }
            else if (at !== null && at > (skip + seconds) * 1000)
            {
                break;
            }
        }
        first ??= call.time;
        previous = call.time;
        current = new Map();
    }
    return frames;
}

/**
 * The frames of a log file.
 *
 * @param {string} file @param {Parameters<typeof framesOf>[1]} [window]
 */
export function readFrames(file, window){
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    return framesOf(lines, window);
}

/** @param {number[]} values */
function median(values){
    const sorted = [...values].sort((a, b)=>a - b);
    return sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)];
}

/**
 * Every function that crossed in any frame: in how many frames, how often a
 * frame where it did, and how often in all.
 *
 * @param {Frame[]} frames
 * @returns {Map<string, Crossing>}
 */
export function functionsOf(frames){
    /** @type {Map<string, Crossing>} */
    const functions = new Map();
    for (const frame of frames)
    {
        for (const [name, count] of frame.calls)
        {
            const entry = functions.get(name) ?? { frames: [], counts: [], total: 0 };
            entry.frames.push(frame);
            entry.counts.push(count);
            entry.total += count;
            functions.set(name, entry);
        }
    }
    return functions;
}

/**
 * The frames a function crossed in, consecutive frames with one count joined:
 * `#12-#40 x3, #41 x5`.
 *
 * @param {Frame[]} frames @param {number[]} counts
 */
export function framesText(frames, counts){
    /** @type {string[]} */
    const runs = [];
    for (let at = 0; at < frames.length;)
    {
        let end = at;
        while (end + 1 < frames.length && frames[end + 1].index === frames[end].index + 1
            && counts[end + 1] === counts[at])
        {
            end++;
        }
        runs.push(`#${frames[at].index}${end > at ? `-#${frames[end].index}` : ''} x${counts[at]}`);
        at = end + 1;
    }
    return runs.join(', ');
}

/** @param {number | null} ms */
const seconds = ms=>(ms === null ? '-' : `${(ms / 1000).toFixed(3)} s`);

/**
 * What the frames of one log were and what crossed in each.
 *
 * @param {Frame[]} frames
 * @returns {string[]}
 */
export function frameLines(frames){
    if (frames.length === 0)
    {
        return ['no frame: no presenting call in the window'];
    }
    const times = frames.map(frame=>frame.ms).filter(ms=>ms !== null);
    const first = frames[0];
    const last = frames[frames.length - 1];
    const span = first.at === null || last.at === null ? null
        : last.at - first.at + (first.ms ?? 0);
    const average = times.reduce((a, b)=>a + b, 0) / times.length;
    const lines = [`${frames.length} frames, #${first.index}-#${last.index}`
        + (span === null ? '' : ` over ${seconds(span)}`)
        + (times.length === 0 ? '' : `; a frame ${average.toFixed(1)} ms on average,`
            + ` median ${median(times).toFixed(1)}, longest ${Math.max(...times).toFixed(1)}`),
    '', 'frame  at  ms  calls  functions (count)'];
    for (const frame of frames)
    {
        const calls = [...frame.calls].sort((a, b)=>b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
        const total = calls.reduce((sum, [, count])=>sum + count, 0);
        const ms = frame.ms === null ? '-' : frame.ms.toFixed(1);
        lines.push(`#${frame.index}  ${seconds(frame.at)}  ${ms}`
            + `  ${total}  ${calls.map(([name, count])=>`${name} ${count}`).join(', ')}`);
    }
    lines.push('', `every function that crossed: frames it crossed in (of ${frames.length}),`
        + ' a frame where it did (min/median/max), in all');
    const functions = [...functionsOf(frames)].sort((a, b)=>b[1].frames.length - a[1].frames.length
        || b[1].total - a[1].total);
    for (const [name, entry] of functions)
    {
        lines.push(`  ${name}  ${entry.frames.length}  ${Math.min(...entry.counts)}`
            + `/${median(entry.counts)}/${Math.max(...entry.counts)}  ${entry.total}`);
    }
    return lines;
}

/**
 * The functions that cross in one log's frames and in none of the other's,
 * both ways, then those in both whose median count a frame differs.
 *
 * @param {Frame[]} base @param {Frame[]} changed
 * @param {string} [baseName] @param {string} [changedName]
 * @returns {string[]}
 */
export function diffLines(base, changed, baseName = 'base', changedName = 'changed'){
    const before = functionsOf(base);
    const after = functionsOf(changed);
    /**
     * @param {typeof after} here @param {typeof after} there @param {number} of
     * @param {string} title
     */
    const only = (here, there, of, title)=>{
        const names = [...here.keys()].filter(name=>!there.has(name))
            .sort((a, b)=>(here.get(b)?.frames.length ?? 0) - (here.get(a)?.frames.length ?? 0));
        return [`${title}: ${names.length}`, ...names.map(name=>{
            const { frames, counts, total } = /** @type {Crossing} */ (here.get(name));
            return `  ${name}: ${frames.length} of ${of} frames, a frame ${median(counts)}`
                + ` (max ${Math.max(...counts)}), ${total} in all; ${framesText(frames, counts)}`;
        })];
    };
    /** @param {{ counts: number[] } | undefined} entry @param {number} of */
    const perFrame = (entry, of)=>(entry ? entry.counts.reduce((a, b)=>a + b, 0) / of : 0);
    const both = [...after.keys()].filter(name=>before.has(name))
        .map(name=>({ name, was: perFrame(before.get(name), base.length),
            is: perFrame(after.get(name), changed.length) }))
        .filter(({ was, is })=>Math.abs(is - was) >= Math.max(0.5, 0.1 * Math.max(was, is)))
        .sort((a, b)=>Math.abs(b.is - b.was) - Math.abs(a.is - a.was));
    return [
        `${baseName}: ${base.length} frames; ${changedName}: ${changed.length} frames`, '',
        ...only(after, before, changed.length,
            `crossing on ${changedName} in frames and never on ${baseName}`), '',
        ...only(before, after, base.length,
            `crossing on ${baseName} in frames and never on ${changedName}`), '',
        'crossing on both, calls a frame (over all frames) differing by a tenth and at least 0.5:'
            + ` ${both.length}`,
        ...both.map(({ name, was, is })=>`  ${name}: ${baseName} ${was.toFixed(1)},`
            + ` ${changedName} ${is.toFixed(1)}`),
    ];
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const imageText = option(argv, '--image');
    const window = { skip: number(argv, '--skip', 0), seconds: number(argv, '--seconds', Infinity),
        image: imageText ? new RegExp(imageText) : null, interfaces: interfaceNames() };
    const files = argv.filter((arg, at)=>!arg.startsWith('--')
        && !['--skip', '--seconds', '--image'].includes(argv[at - 1]));
    if (files[0] === 'diff' && files.length === 3)
    {
        const [base, changed] = await Promise.all([readFrames(files[1], window),
            readFrames(files[2], window)]);
        console.log(diffLines(base, changed, basename(files[1]), basename(files[2])).join('\n'));
    }
    else if (files.length === 1 && files[0] !== 'diff')
    {
        console.log(frameLines(await readFrames(files[0], window)).join('\n'));
    }
    else
    {
        console.error('usage: node tools/read/frame-calls.mjs <log> [--skip S] [--seconds S]'
            + ' [--image REGEX]\n       node tools/read/frame-calls.mjs diff <base-log> <log>'
            + ' [--skip S] [--seconds S] [--image REGEX]');
        process.exit(2);
    }
}
