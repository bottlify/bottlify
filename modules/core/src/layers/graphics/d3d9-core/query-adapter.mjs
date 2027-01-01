/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { BufferUsage, MapMode } from '../webgpu/gpu-flags.js';

/** What one set counts, WebGPU's most; the submits a pass is still opened to count after the last
 * query, and the sets kept for the next. */
const SLOTS = 4096, LATELY = 60, KEPT = 4;

/**
 * Occlusion counts. A pass goes on over queries that begin and end in it: each stretch between two
 * such changes has a slot of the submit's set, which every query open over it adds up. A count
 * comes back once the submit has gone, which a GetData that flushes asks for (`waits`).
 *
 * @param {any} device @param {any} options
 */
export function queryAdapter(device, options){
    const open = new Set();
    /** @type {any[]} */
    const pool = [];
    let disposed = false, since = LATELY, slot = -1, counts = false;
    /** What this submit counts in, null while nothing has. @type {any} */
    let room = null;
    function opened(){
        if (!room)
        {
            room = pool.pop() ?? {
                set: device.createQuerySet({ type: 'occlusion', count: SLOTS }),
                result: device.createBuffer({ size: 8 * SLOTS,
                    usage: BufferUsage.QUERY_RESOLVE | BufferUsage.COPY_SRC }),
                read: device.createBuffer({ size: 8 * SLOTS,
                    usage: BufferUsage.COPY_DST | BufferUsage.MAP_READ }),
            };
            room.used = 0;
            const own = room;
            own.answer = new Promise((resolve, reject)=>Object.assign(own, { resolve, reject }));
            own.answer.catch(()=>{});
        }
        return room;
    }
    /** @param {any} one */
    function destroy(one){
        one.set.destroy();
        one.result.destroy();
        one.read.destroy();
    }
    /** @param {any} one */
    async function read(one){
        try
        {
            await one.read.mapAsync(MapMode.READ, 0, 8 * one.used);
            const values = new BigUint64Array(one.read.getMappedRange(0, 8 * one.used)).slice();
            one.read.unmap();
            one.resolve(values);
        }
        catch (e){
            one.reject(e);
        }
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
        if (open.size > 0)
        {
            const { answer } = room;
            // `full` is asked at each run of calls: past it, what is drawn counts as seen.
            slot = room.used < SLOTS ? room.used++ : -1;
            slot < 0 || pass.beginOcclusionQuery(slot);
            for (const query of open)
            {
                query.open.push({ answer, slot });
            }
        }
    }
    return {
        start(){
            counts = open.size > 0 || since < LATELY;
            return counts ? opened().set : undefined;
        },
        begin: go,
        /** @param {any} pass */
        finish(pass){
            stop(pass);
            pass.end();
        },
        /** Queries that begin or end, over the pass under way if there is one.
         * @param {any} pass @param {() => void} change */
        change(pass, change){
            pass && stop(pass);
            change();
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
                room.used ? read(room) : pool.push(room);
                room = null;
            }
        },
        dispose(){
            disposed = true;
            open.clear();
            pool.splice(0).forEach(destroy);
        },
        api: {
            createOcclusionQuery(){
                return { open: null, latest: null, block: -1, measurement: 0 };
            },
            /** @param {any} query */
            beginOcclusion(query){
                query.open = [];
                open.add(query);
            },
            /** @param {any} query */
            endOcclusion(query){
                open.delete(query);
                const parts = query.open ?? [];
                const { block, measurement } = query;
                query.open = null;
                query.block = -1;
                /** @type {any} */
                const count = { state: 'pending', value: null, room };
                query.latest = count;
                count.settled = Promise.all(parts.map((/** @type {any} */ part)=>part.answer))
                    .then(answers=>{
                        const value = answers.reduce((sum, values, i)=>sum
                            + (parts[i].slot < 0 ? 1 : Number(values[parts[i].slot])), 0) >>> 0;
                        if (block !== -1)
                        {
                            options.storeCount?.(block, measurement, value);
                        }
                        count.value = value;
                        count.state = 'done';
                        count.room = null;
                        options.occlusionCounted?.();
                        return value;
                    });
            },
            /** @param {any} query */
            occlusionResult(query){
                return query.open ? { state: 'building' } : query.latest ?? { state: 'none' };
            },
        },
    };
}
