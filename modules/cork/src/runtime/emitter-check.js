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
import { relinkBatchBy } from './emit-jobs.js';
import { relinkForming } from './relink-forming.js';
import { bytesAt } from './kept-view.js';
import { RELAXED_READS, addCounted, rowAt, rowMessage, rowOk } from './batch-rows.js';
import { STOPS, placeOf } from './record-words.js';

/** Differences told with all they are, of a worker's; the rest are counted. */
const TOLD_MOST = 8;
const BY_JAVASCRIPT = { emitRegion, beginModule, relinkForming };
const CODE_SECTION = 10;

const hex = (/** @type {number} */ value)=>`0x${value.toString(16)}`;
const bytesOf = (/** @type {Uint8Array} */ bytes, /** @type {number} */ at)=>
    Array.from(bytes.subarray(Math.max(0, at - 4), at + 12), byte=>
        byte.toString(16).padStart(2, '0')).join(' ');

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

/** A module's functions' bodies, in its order. @param {Uint8Array} bytes */
export function bodiesIn(bytes){
    /** @type {Uint8Array[]} */
    const bodies = [];
    const place = { at: 8 };
    while (place.at < bytes.length)
    {
        const id = bytes[place.at++];
        const size = numberAt(bytes, place);
        const end = place.at + size;
        for (let left = id === CODE_SECTION ? numberAt(bytes, place) : 0; left > 0; left--)
        {
            const length = numberAt(bytes, place);
            bodies.push(bytes.slice(place.at, place.at + length));
            place.at += length;
        }
        place.at = end;
    }
    return bodies;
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
            // One made in place says where its bytes lie.
            const [mine, theirs] = [batch, reference].map(({ module })=>
                bodiesIn(bytesAt(module.buffer, module.byteOffset, module.length)));
            let at = 0, apart = false;
            const copies = new Map();
            for (let i = 0; i < (batch.bodies?.length ?? 0); i += 3)
            {
                copies.set(batch.bodies?.items[i], (batch.bodies?.items[i + 2] ?? -1) >= 0);
            }
            for (let row = 0; row < batch.rows.count && !apart; row++)
            {
                const job = /** @type {any} */ (jobs[row]);
                const ok = [batch, reference].map(({ rows })=>rowOk(rows, row));
                if (!ok[0] || !ok[1])
                {
                    // Written meanwhile; what follows calls by other numbers where one has it.
                    counts.changed++;
                    apart = ok[0] !== ok[1];
                    continue;
                }
                counts.regions++;
                const whose = `${hex(job.entry)} top ${job.entryTop} ${job.hash}`
                    + `${batch.how ? ` (${batch.how[row]})` : ''} under ${JSON.stringify({
                        checked: job.checked, copies: job.copies, precision: job.precision,
                        floats: job.floats, frames: job.frameFallback, own: job.ownWindows,
                        reads: options.checkReads, flat: options.flat,
                        loose: options.looseStacks, stops: job.stops, bases: job.bases,
                        targets: job.targets })}`;
                for (let n = copies.get(row) ? 2 : 1; n > 0; n--, at++)
                {
                    const [rust, script] = [mine[at], theirs[at]];
                    const first = rust?.findIndex((byte, k)=>byte !== script?.[k]) ?? 0;
                    if (rust?.length !== script?.length || first >= 0)
                    {
                        say(`the code of ${whose}: ${rust?.length} and ${script?.length} bytes,`
                            + ` from ${first}: Rust ${rust && bytesOf(rust, first)}, JavaScript ${
                                script && bytesOf(script, first)}`);
                    }
                }
                if (told(batch.rows, row) !== told(reference.rows, row))
                {
                    say(`what is told of ${whose}: Rust ${told(batch.rows, row).slice(0, 400)},`
                        + ` JavaScript ${told(reference.rows, row).slice(0, 400)}`);
                }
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
