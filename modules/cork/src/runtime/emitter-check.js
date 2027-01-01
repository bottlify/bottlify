/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * emitter-check - what the emitter in Rust made of a batch held to what the JavaScript makes of the
 * same request in the same memory: each region formed again as the Rust chose it, by its hash; its
 * function's bytes; what is told of it. How far a region goes is not held to it: that follows from
 * what ran by then and what others hold, and both move. The Rust's goes on to run.
 * cold: a run under observation has it
 */

import { beginModule } from './built-module.js';
import { emitRegion } from '../emit/region.js';
import { decodeFunctions } from '../testing/wasm-liveness.js';
import { importedAt } from './module-bytes.js';
import { relinkBatchBy } from './emit-jobs.js';
import { relinkForming } from './relink-forming.js';
import { bytesAt } from './kept-view.js';
import { RELAXED_READS, addCounted, rowAt, rowMessage, rowOk } from './batch-rows.js';
import { STOPS, placeOf } from './record-words.js';

/** Differences told with all they are, of a worker's; the rest are counted. */
const TOLD_MOST = 8;
const BY_JAVASCRIPT = { emitRegion, beginModule, relinkForming };
const CUSTOM_SECTION = 0, IMPORT_SECTION = 2, CODE_SECTION = 10;

const hex = (/** @type {number} */ value)=>`0x${value.toString(16)}`;

/** A number of a module's. @param {Uint8Array} bytes @param {{ at: number }} place */
function numberAt(bytes, place){
    let value = 0;
    for (let shift = 0; ; shift += 7)
    {
        if (place.at >= bytes.length)
        {
            throw new Error('no module of a translator\'s');
        }
        const byte = bytes[place.at++];
        value += (byte & 127) * 2 ** shift;
        if (byte < 128)
        {
            return value;
        }
    }
}

/**
 * A module's functions by the names it has for them, a region's `r` and its address and of its
 * loops' copies that and `-copies`: a module puts its functions in an order of its own.
 * @param {Uint8Array} bytes @returns {{ name: string, body: Uint8Array }[]} */
export function functionsIn(bytes){
    /** @type {Uint8Array[]} */
    const bodies = [];
    /** @type {Map<number, string>} */
    const names = new Map();
    const place = { at: 8 };
    /** @type {number[]} */
    const imports = [];
    while (place.at < bytes.length)
    {
        const id = bytes[place.at++];
        const size = numberAt(bytes, place);
        const end = place.at + size;
        if (id === IMPORT_SECTION)
        {
            importedAt(bytes, place.at, imports);
        }
        for (let left = id === CODE_SECTION ? numberAt(bytes, place) : 0; left > 0; left--)
        {
            const length = numberAt(bytes, place);
            bodies.push(bytes.slice(place.at, place.at + length));
            place.at += length;
        }
        if (id === CUSTOM_SECTION && textAt(bytes, place) === 'name')
        {
            // The one part of it there is: the functions'.
            place.at++;
            numberAt(bytes, place);
            for (let left = numberAt(bytes, place); left > 0; left--)
            {
                names.set(numberAt(bytes, place), textAt(bytes, place));
            }
        }
        place.at = end;
    }
    const nameOf = (/** @type {number} */ k)=>names.get(imports.length + k) ?? `function ${k}`;
    return bodies.map((body, k)=>({ body, name: nameOf(k) }));
}

/** @param {Uint8Array} bytes @param {{ at: number }} place */
function textAt(bytes, place){
    const length = numberAt(bytes, place);
    place.at += length;
    return String.fromCharCode(...bytes.subarray(place.at - length, place.at));
}

/** A function's instructions as text, its locals without their numbers: those follow from how often
 * each is named, so one instruction more gives all of them others.
 * @param {import('../testing/wasm-liveness.js').Op[]} ops */
const textOf = ops=>ops.map(({ op, value, targets })=>{
    const said = op >= 0x20 && op <= 0x22 || value === undefined ? '' : `:${value}`;
    return `${op.toString(16)}${said}${targets === undefined ? '' : `:${targets.join('.')}`}`;
});

/** What one function has past the other: where they part and meet again, what lies between at each
 * side, and of which instructions it has more.
 * @param {Parameters<typeof textOf>[0]} rust @param {Parameters<typeof textOf>[0]} script */
export function partedBy(rust, script){
    const [mine, theirs] = [rust, script].map(textOf);
    let from = 0, end = 0;
    const most = Math.min(mine.length, theirs.length);
    while (from < most && mine[from] === theirs[from])
    {
        from++;
    }
    while (end < most - from && mine.at(-1 - end) === theirs.at(-1 - end))
    {
        end++;
    }
    /** @type {Record<string, number>} */
    const more = {};
    [mine, theirs].forEach((list, side)=>list.forEach(one=>{
        const [op] = one.split(':');
        more[op] = (more[op] ?? 0) + (side === 0 ? 1 : -1);
    }));
    const between = (/** @type {string[]} */ list)=>{
        const part = list.slice(from, list.length - end);
        return `${part.length} [${part.slice(0, 40).join(' ')}${part.length > 40
            ? ` ... ${part.slice(-20).join(' ')}` : ''}]`;
    };
    return `${mine.length} and ${theirs.length} instructions, apart from ${from} on, the last`
        + ` ${end} alike; before it ${mine.slice(Math.max(0, from - 12), from).join(' ')}; Rust ${
            between(mine)}; JavaScript ${between(theirs)}; more of ${JSON.stringify(
            Object.fromEntries(Object.entries(more).filter(([, count])=>count !== 0)))}`;
}

/** What is told of a batch's region, by value. @param {import('./batch-rows.js').BatchRows} rows
 * @param {number} row */
function told(rows, row){
    if (!rowOk(rows, row))
    {
        return `none: ${rowMessage(rows, row)}`;
    }
    /** @type {Record<string, number>[]} */
    const counted = [];
    for (let kind = 0; kind <= RELAXED_READS; kind++)
    {
        addCounted(rows, row, kind, counted[kind] = {});
    }
    const at = rowAt(rows, row);
    const own = rows.words.subarray(at, placeOf(rows.words, at, STOPS));
    return JSON.stringify([...own, ...counted.map(of=>Object.entries(of).sort())]);
}

/** @param {Uint8Array} one @param {Uint8Array} other */
function sameBytes(one, other){
    for (let k = 0; k < one.length; k++)
    {
        if (one[k] !== other[k])
        {
            return false;
        }
    }
    return one.length === other.length;
}

/** Which of the jobs a function is of by its name, -1 for none.
 * @param {readonly any[]} jobs @param {string} name */
function rowNamed(jobs, name){
    for (let row = 0; row < jobs.length; row++)
    {
        const own = `r${jobs[row].entry.toString(16).padStart(8, '0')}`;
        if (name === own || name === `${own}-copies`)
        {
            return row;
        }
    }
    return -1;
}

/** A job as what it is emitted under says it. @param {any} job @param {number} row
 * @param {import('./emit-jobs.js').BuiltBatch} batch @param {any} options */
const whose = (job, row, { how }, { checkReads, flat, looseStacks })=>`${hex(job.entry)} top ${
    job.entryTop} ${job.hash}${how ? ` (${how[row]})` : ''} under ${JSON.stringify({
    checked: job.checked, copies: job.copies, precision: job.precision, floats: job.floats,
    frames: job.frameFallback, own: job.ownWindows, reads: checkReads, flat, loose: looseStacks,
    stops: job.stops?.length, bases: job.bases, targets: job.targets?.length })}`;

/** One worker's, a batch at a time: `made` before the Rust emits, `held` once it has. */
export function emitterCheck(){
    const counts = { batches: 0, regions: 0, changed: 0, wrong: 0 };
    /** @type {string[]} */
    let differ = [];
    let tellings = 0;
    /** @type {import('./emit-jobs.js').BuiltBatch | null} */
    let made = null;
    const say = (/** @type {string} */ what)=>{
        counts.wrong++;
        tellings++ < TOLD_MOST && differ.push(what);
    };
    return {
        /** @param {Parameters<typeof relinkBatchBy>[1]} asked
         * @param {Parameters<typeof relinkBatchBy>[2]} layout
         * @param {Parameters<typeof relinkBatchBy>[3]} features @param {any} options */
        made(asked, layout, features, options){
            made = relinkBatchBy(BY_JAVASCRIPT, { ...asked, from: undefined }, layout, features,
                { ...options, kept: false, room: undefined, progress: undefined });
        },
        /** @param {Parameters<typeof relinkBatchBy>[1]} asked
         * @param {import('./emit-jobs.js').BuiltBatch} batch @param {any} options */
        held({ jobs }, batch, options){
            const reference = /** @type {NonNullable<typeof made>} */ (made);
            made = null;
            counts.batches++;
            const ok = jobs.map((_, row)=>[batch, reference].map(({ rows })=>rowOk(rows, row)));
            const changed = ok.filter(([rust, script])=>!rust || !script).length;
            counts.changed += changed;
            counts.regions += jobs.length - changed;
            jobs.forEach((_, row)=>{
                const [rust, script] = ok[row][0] && ok[row][1]
                    ? [told(batch.rows, row), told(reference.rows, row)] : ['', ''];
                rust === script || say(`what is told of ${whose(jobs[row], row, batch, options)}:`
                    + ` Rust ${rust.slice(0, 400)}, JavaScript ${script.slice(0, 400)}`);
            });
            if (ok.some(([rust, script])=>rust !== script))
            {
                // Written meanwhile: one has functions the other has not, and every call of a
                // neighbour is by another number.
                return;
            }
            // One made in place says where its bytes lie.
            const wasms = [batch, reference].map(({ module })=>
                bytesAt(module.buffer, module.byteOffset, module.length));
            const [mine, theirs] = wasms.map(functionsIn);
            for (let k = 0; k < mine.length; k++)
            {
                const { name, body } = mine[k];
                const other = theirs[k];
                if (other?.name === name && sameBytes(body, other.body))
                {
                    continue;
                }
                const row = rowNamed(jobs, name);
                const code = other?.name !== name ? `which is ${other?.name} of the JavaScript`
                    : partedBy(decodeFunctions(wasms[0])[k].ops, decodeFunctions(wasms[1])[k].ops);
                say(`the code of ${name}, ${k} of ${mine.length} and ${theirs.length}, ${row < 0
                    ? 'no region\'s' : whose(jobs[row], row, batch, options)}: ${body.length} and ${
                    other?.body.length} bytes, ${code}`);
            }
        },
        /** What came of it since it was last asked. */
        take(){
            const answer = { counts: { ...counts }, differ };
            Object.keys(counts).forEach(name=>{
                counts[/** @type {keyof typeof counts} */ (name)] = 0;
            });
            differ = [];
            return answer;
        },
    };
}
/** @typedef {ReturnType<ReturnType<typeof emitterCheck>['take']>} Checked */
