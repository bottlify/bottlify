/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The functions of running regions read out of the store for a relink, which puts them into one
 * module: by a region's record, which says what it was emitted as, and its batch's module. A
 * second copy of each function kept beside the store took 243 MiB of a level.
 */

import { createReader } from '@bottlify/cellar';
import { atWorkspaceEnd } from '../emit/workspace.js';
import { unpackRegion } from './cache.js';
import { ModuleFunctions } from './module-functions.js';
import { compressedLength, inflateInto, unframe } from './record-frame.js';

/**
 * Where a region's function is stored: its record's name, its module's key as the record says
 * it, and that module's record's name.
 * @typedef {{ record: string, key: string, module: string }} StoredAt
 */

/** @typedef {{ index: number, copies: number,
 *     region: Omit<import('./emit-built.js').BatchRegion, 'exportName'> }} TakenFunction
 *     its functions' indices in the module they were put into, `copies` -1 for none, and what
 *     its record says of it */

/** What an emitter counts as it emits, and a function taken as it is was counted by once. */
const COUNTED = Object.freeze({ unsupported: Object.freeze([]), refusals: Object.freeze([]),
    relaxedReads: Object.freeze([]), x87RelaxedReads: 0 });

/** Whether two of a shape's values are alike, lists by what is in them.
 * @param {unknown} a @param {unknown} b @returns {boolean} */
export const same = (a, b)=>a === b || Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, i)=>same(value, b[i]));

/** Whether a record's function is what emitting the job would make.
 * @param {import('./cache.js').CachedRegion} record
 * @param {import('./emit-built.js').RelinkJob} job */
function isOf({ shape, entryTop }, job){
    return shape !== undefined && shape.hash === job.hash && entryTop === job.entryTop
        && (shape.wide === true) === (job.precision === 'wide')
        && (shape.narrow === true) === (job.precision === 'narrow')
        && (shape.floats === true) === (job.floats === true)
        && (shape.checked === true) === (job.checked === true)
        && (shape.copies === true) === (job.copies === true)
        && (shape.ownWindows === true) === (job.ownWindows === true)
        && (shape.frameFallback ?? 0) === (job.frameFallback ?? 0)
        && same(shape.targets, job.targets) && same(shape.stops, job.stops)
        && same(shape.bases, job.bases);
}

/**
 * `storedFunctions` of a store whose records lie in the run's cache (`recordIndex`), read by a
 * reader that asks the keeper nothing.
 * @param {import('@bottlify/cellar').SharedIndex} shared
 */
export function storedIn(shared){
    const reader = createReader({ shared, keeper: { ownThread: false, reserve: ()=>false,
        raise: ()=>false, raiseLater(){}, drop(){} } });
    return storedFunctions((name, read)=>reader.with(name, read));
}

const NO_BYTES = new Uint8Array(0);
/** The most room kept from one batch for the next. */
const ROOM_KEPT = 1 << 20;
/** Where this thread inflates a module, one at a time. A room of each batch's own, as long as
 * its module, was the most a WebKit tab made of the stored records. */
let room = NO_BYTES;
/** Whose module lies in it. @type {ModuleFunctions | null} */
let roomIn = null;
atWorkspaceEnd(()=>{
    room = NO_BYTES;
    roomIn = null;
});

/** @param {number} size @param {ModuleFunctions} by */
function roomFor(size, by){
    roomIn = by;
    if (room.length < size)
    {
        room = new Uint8Array(Math.max(size, 2 * room.length, 1 << 16));
    }
    return room;
}

/**
 * @param {<T>(name: string, read: (framed: Uint8Array) => T) => T | undefined} withBody
 *     a record as the store keeps it, lent for the call; undefined where it is not in memory
 */
export function storedFunctions(withBody){
    // One module at a time: a relink's jobs come with a module's regions together.
    let name = '';
    const functions = new ModuleFunctions();
    /** Its module's bytes, in the thread's room (`roomFor`). @type {Uint8Array | null} */
    let wasm = null;
    /** Whether the module of that name was one. */
    let opened = false;
    /** @param {string} wanted */
    const open = wanted=>{
        // One that was not in memory may be by now.
        if (wanted === name && opened && roomIn === functions)
        {
            return true;
        }
        name = wanted;
        opened = false;
        return opened = withBody(wanted, framed=>{
            const length = compressedLength(framed);
            const size = length < 0 ? framed.length - 1 : length;
            const record = roomFor(size, functions).subarray(0, size);
            if (length >= 0)
            {
                inflateInto(framed, record);
            }
            else
            {
                record.set(/** @type {Uint8Array} */ (unframe(framed)));
            }
            wasm = unpackRegion(record)?.module ?? null;
            return wasm !== null && wasm.length > 0 && functions.open(wasm);
        }) ?? false;
    };
    return {
        /** A stored module's bytes, lent until another is asked for; null where it is not in
         * memory. @param {string} at  its record's name @returns {Uint8Array | null} */
        module: at=>(open(at) ? wasm : null),
        /**
         * A region's functions put into `m` as they were emitted, or why not.
         * @param {StoredAt | undefined} at @param {import('./emit-built.js').RelinkJob} job
         * @param {string} options  what the relink emits under (`BuiltBatch.options`)
         * @param {import('../wasm/encoder.js').ModuleBuilder} m
         * @returns {TakenFunction | string}
         */
        take(at, job, options, m){
            const record = at && withBody(at.record, framed=>{
                const bytes = unframe(framed);
                return bytes && unpackRegion(bytes);
            });
            if (!at || !record)
            {
                return 'no record';
            }
            if (!isOf(record, job))
            {
                return 'other code';
            }
            if (record.options !== options)
            {
                return 'other options';
            }
            if (record.moduleKey !== at.key)
            {
                return 'another module since';
            }
            const before = m.functions.length;
            let index = -1;
            try
            {
                index = open(at.module) ? functions.put(m, Number(record.exportName?.slice(1) ?? 0))
                    : -1;
            }
            catch {
                // Cut short, or bytes of something else: made again.
                opened = false;
                m.functions.length = before;
            }
            return index < 0 ? 'no module' : { index,
                copies: m.functions.length - before > 1 ? index + 1 : -1,
                region: { .../** @type {any} */ (COUNTED), labels: record.labels, cut: record.cut,
                    closed: record.closed ?? [], entryTop: record.entryTop,
                    instructions: record.instructions,
                    ...record.privateLabels ? { privateLabels: record.privateLabels } : {} } };
        },
        /** Lets go of the module read last: a batch done, nothing of it is held. */
        release(){
            name = '';
            opened = false;
            wasm = null;
            functions.wasm = NO_BYTES;
            room = room.length > ROOM_KEPT ? NO_BYTES : room;
        },
    };
}
