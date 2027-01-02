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

/** One measurement of a query: what it counted so far, and the stretches whose counts are to come. */
class Count {
    /** @type {Promise<number | null> | null} */
    promise = null;
    state = 'building';
    /** @type {number | null} */
    value = null;
    sum = 0;
    /** Stretches of it that are not in. */
    left = 0;
    block = -1;
    measurement = 0;
    /** The submit that counts the last of it. @type {any} */
    room = null;
    /** Whether its query has a later one: it is free once it is known. */
    passed = false;
    /** The free one after this. @type {Count | null} */
    next = null;

    begin(){
        this.promise = null;
        this.state = 'building';
        this.value = null;
        this.sum = 0;
        this.left = 0;
        this.block = -1;
        this.measurement = 0;
        this.room = null;
        this.passed = false;
    }

    /** Resolved with the count, for a program that waits for it. */
    get settled(){
        // cold: a program that polls never asks
        return this.promise ??= this.state === 'done' ? Promise.resolve(this.value)
            : new Promise((resolve, reject)=>{
                this.resolve = resolve;
                this.reject = reject;
            });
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
    /** Those that ended with nothing drawn: known once the caller is done. @type {Count[]} */
    const empty = [];
    let empties = 0;
    /** @type {any[]} */
    const pool = [];
    /** The first of the records nobody reads any more. @type {Count | null} */
    let free = null;
    /** @param {Count} count */
    function giveBack(count){
        count.next = free;
        free = count;
    }
    /** A query's record before the last. Who waits for it holds its promise, not it.
     * @param {Count | null} count */
    function outlived(count){
        if (count)
        {
            count.passed = true;
            count.state === 'done' && giveBack(count);
        }
    }
    let disposed = false, since = LATELY, slot = -1, counts = false, telling = false;
    /** What this submit counts in, null while nothing has. @type {any} */
    let room = null;
    function fresh(){
        const count = free ?? new Count();
        free = count.next;
        count.next = null;
        count.begin();
        return count;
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
        count.passed && giveBack(count);
    }
    /** @param {any} own  its counts, which are mapped */
    function add(own){
        // The low word of each: a count is given in 32 bits.
        const words = new Uint32Array(own.read.getMappedRange(0, 8 * own.used));
        const { parts, slots } = own;
        for (let k = 0; k < own.held; k++)
        {
            const at = slots[k];
            const count = parts[k];
            count.sum += at < 0 ? 1 : words[2 * at];
            count.left--;
        }
        own.read.unmap();
        for (let k = 0; k < own.held; k++)
        {
            const count = parts[k];
            parts[k] = null;
            count.left === 0 && count.state === 'pending' && settle(count);
        }
        own.held = 0;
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
                    own.parts[k] = null;
                }
                own.held = 0;
                over(own);
            },
        };
        return own;
    }
    function opened(){
        if (!room)
        {
            room = pool.pop() ?? made();
            room.used = 0;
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
    function tellEmpty(){
        telling = false;
        while (empties > 0)
        {
            const count = empty[--empties];
            count.state === 'pending' && count.left === 0 && settle(count);
        }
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
                outlived(query.latest);
                query.latest = count;
                if (count.left === 0)
                {
                    empty[empties++] = count;
                    telling || queueMicrotask(tellEmpty);
                    telling = true;
                }
            },
            /** @param {any} query */
            occlusionResult(query){
                return query.open ? BUILDING : query.latest ?? NONE;
            },
        },
    };
}
