/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { BufferUsage, MapMode } from '../webgpu/gpu-flags.js';

/** What one set counts, WebGPU's most; the submits a pass is still opened to count after the last
 * query, and the sets kept for the next. */
const SLOTS = 4096, LATELY = 60, KEPT = 4;

/** What is said of a query that counts yet, and of one that never did. */
const BUILDING = Object.freeze({ state: 'building' });
const NONE = Object.freeze({ state: 'none' });

/** A measurement of a query that begins. `sum` is what it counted so far and `left` the stretches
 * whose counts are to come, the last by the submit of `room`; `passed`: its query has a later one;
 * `next` is the free one after it. */
const BEGUN = Object.freeze({ state: 'building', value: null, sum: 0, left: 0, block: -1,
    measurement: 0, room: null, passed: false, promise: null, next: null });

/** @typedef {any} Count */
class Counted {
    constructor(){
        Object.assign(/** @type {Count} */ (this), BEGUN);
    }

    /** Resolved with the count, for a program that waits for it. */
    get settled(){
        // cold: a program that polls never asks
        const count = /** @type {Count} */ (this);
        return count.promise ??= count.state === 'done' ? Promise.resolve(count.value)
            : new Promise((resolve, reject)=>void Object.assign(count, { resolve, reject }));
    }
}

/**
 * Occlusion counts. A pass goes on over queries that begin and end in it: each stretch between two
 * such changes has a slot of the submit's set, which every query open over it adds up. A count
 * comes back once the submit has gone, which a GetData that flushes asks for (`waits`). Nothing is
 * made for a query but its first record: a scene may ask hundreds in a frame.
 *
 * @param {any} device @param {any} options
 */
export function queryAdapter(device, options){
    // How many each list holds is beside it: one cut short gives its room back, and takes it again.
    /** The records of the queries that count now. @type {any[]} */
    const open = [];
    let opens = 0;
    /** @type {any[]} */
    const pool = [];
    /** The first of the records nobody reads any more. @type {Count | null} */
    let free = null;
    /** A record is free once it is known and its query has a later one. Who waits for it holds its
     * promise, not it. @param {Count} count */
    function spare(count, passed = count.passed){
        count.passed = passed;
        if (passed && count.state === 'done')
        {
            count.next = free;
            free = count;
        }
    }
    let disposed = false, since = LATELY, slot = -1, counts = false;
    /** What this submit counts in, null while nothing has. @type {any} */
    let room = null;
    function fresh(){
        const count = free ?? new Counted();
        free = count.next;
        return Object.assign(count, BEGUN);
    }
    /** A record all of whose stretches are in. @param {Count} count */
    function settle(count){
        const { block, measurement } = count;
        const value = count.sum >>> 0;
        if (block !== -1)
        {
            options.storeCount?.(block, measurement, value);
        }
        count.value = value;
        count.state = 'done';
        count.room = null;
        options.occlusionCounted?.();
        count.promise && count.resolve?.(value);
        spare(count);
    }
    /** @param {any} own  its counts, which are mapped */
    function add(own){
        // The low word of each: a count is given in 32 bits.
        const words = new Uint32Array(own.read.getMappedRange(0, 8 * own.used));
        const { parts, slots } = own;
        for (let k = 0; k < own.held; k++)
        {
            const count = parts[k];
            count.sum += slots[k] < 0 ? 1 : words[2 * slots[k]];
            --count.left === 0 && count.state === 'pending' && settle(count);
        }
        own.read.unmap();
    }
    function made(){
        // cold: once a submit that finds none free
        const own = {
            set: device.createQuerySet({ type: 'occlusion', count: SLOTS }),
            result: device.createBuffer({ size: 8 * SLOTS,
                usage: BufferUsage.QUERY_RESOLVE | BufferUsage.COPY_SRC }),
            read: device.createBuffer({ size: 8 * SLOTS,
                usage: BufferUsage.COPY_DST | BufferUsage.MAP_READ }),
            /** The stretches: whose each is, and its slot, -1 past the last. @type {any[]} */
            parts: [],
            /** @type {number[]} */
            slots: [],
            held: 0,
            used: 0,
            got: ()=>{
                add(own);
                over(own);
            },
            failed: (/** @type {any} */ e)=>{
                for (let k = 0; k < own.held; k++)
                {
                    own.parts[k].promise && own.parts[k].reject?.(e);
                }
                over(own);
            },
        };
        return own;
    }
    function opened(){
        if (!room)
        {
            room = pool.pop() ?? made();
            room.used = room.held = 0;
        }
        return room;
    }
    /** @param {any} one */
    function destroy(one){
        one.set.destroy();
        one.result.destroy();
        one.read.destroy();
    }
    /** @param {any} one  its counts are in, or lost */
    function over(one){
        if (disposed || pool.length >= KEPT)
        {
            destroy(one);
        }
        else
        {
            pool.push(one);
        }
    }
    /** @param {any} pass */
    function stop(pass){
        if (slot >= 0)
        {
            pass.endOcclusionQuery();
            slot = -1;
        }
    }
    /** @param {any} pass */
    function go(pass){
        if (opens > 0)
        {
            // `full` is asked at each run of calls: past it, what is drawn counts as seen.
            slot = room.used < SLOTS ? room.used++ : -1;
            slot < 0 || pass.beginOcclusionQuery(slot);
            for (let k = 0; k < opens; k++)
            {
                open[k].left++;
                room.parts[room.held] = open[k];
                room.slots[room.held++] = slot;
            }
        }
    }
    /** One that ended with nothing drawn. @param {Count} count */
    function tellEmpty(count){
        count.state === 'pending' && count.left === 0 && settle(count);
    }
    return {
        start(){
            counts = opens > 0 || since < LATELY;
            return counts ? opened().set : undefined;
        },
        begin: go,
        /** @param {any} pass */
        finish(pass){
            stop(pass);
            pass.end();
        },
        /** A query begins or ends, over the pass under way if there is one.
         * @param {any} pass @param {any} query @param {boolean} begins */
        change(pass, query, begins){
            pass && stop(pass);
            begins ? this.api.beginOcclusion(query) : this.api.endOcclusion(query);
            since = 0;
            pass && go(pass);
        },
        /** Whether a pass under way was opened to count. */
        counts: ()=>counts,
        full: ()=>room !== null && room.used > SLOTS / 2,
        /** Whether the count waits for the submit under way. @param {any} query */
        waits: query=>room !== null && query.latest?.room === room,
        /** The counts out of the set, with its submit's own commands. @param {any} encoder */
        resolve(encoder){
            if (room?.used)
            {
                encoder.resolveQuerySet(room.set, 0, room.used, room.result, 0);
                encoder.copyBufferToBuffer(room.result, 0, room.read, 0, 8 * room.used);
            }
        },
        submitted(){
            since++;
            if (room)
            {
                room.used ? room.read.mapAsync(MapMode.READ, 0, 8 * room.used)
                    .then(room.got, room.failed) : pool.push(room);
                room = null;
            }
        },
        dispose(){
            disposed = true;
            opens = open.length = 0;
            pool.splice(0).forEach(destroy);
        },
        api: {
            createOcclusionQuery(){
                return { open: null, latest: null, block: -1, measurement: 0 };
            },
            /** @param {any} query */
            beginOcclusion(query){
                const at = query.open ? open.indexOf(query.open) : opens++;
                const count = fresh();
                query.open = count;
                open[at] = count;
            },
            /** @param {any} query */
            endOcclusion(query){
                // An end with no beginning counts nothing.
                const count = query.open ?? fresh();
                const at = open.indexOf(count);
                if (at >= 0)
                {
                    open[at] = open[--opens];
                    open[opens] = null;
                }
                count.block = query.block;
                count.measurement = query.measurement;
                count.state = 'pending';
                count.room = room;
                query.open = null;
                query.block = -1;
                const before = query.latest;
                query.latest = count;
                before && spare(before, true);
                // Known once the caller is done.
                count.left === 0 && Promise.resolve(count).then(tellEmpty);
            },
            /** @param {any} query */
            occlusionResult(query){
                return query.open ? BUILDING : query.latest ?? NONE;
            },
        },
    };
}
