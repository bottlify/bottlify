/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a frame's occlusion queries are counted in and read back from. The queue takes frames one
 * after the other, so one query set and one buffer it is resolved into serve them all; a buffer
 * read back is its frame's until it was read, and the next frame's then.
 */

import { lossOf } from '../loss.js';

/** `GPUMapMode.READ`. */
const READ = 0x0001;
/** @type {number[]} */
const NO_PAIRS = [];
/** The least a buffer holds, in queries. */
const LEAST = 32;

/**
 * A buffer read back. `mapped` and `refused` are made with it, once; the rest is the reading's:
 * who is `told` its counts, or `failed`, with what it gave `by`, the slots `joined` to others, and
 * its place among those read now, -1 for none.
 *
 * @typedef {{ buffer: any, holds: number, count: number, values: number[], at: number,
 *     told: Told | null, failed: Failed | null, by: any, joined: number[] | undefined,
 *     mapped: () => void, refused: (why: unknown) => void }} Room
 */
/**
 * @typedef {(counts: number[], by: any) => void} Told  what each slot counted, in the room's one
 *     list: read at the call, as the next frame that takes the room writes it over
 * @typedef {(why: unknown, by: any) => void} Failed
 */

/**
 * @param {Object} given
 * @param {any} given.device @param {any} given.usage  the backend's `BufferUsage`
 * @param {Pick<ReturnType<typeof import('./device-answers.js').createDeviceAnswers>,
 *     'counted'>} given.answers
 * @param {number} given.most  the queries a frame counts at the most
 */
export function createOcclusionRooms({ device, usage, answers, most }){
    /** @type {any} */
    let set = null;
    /** @type {{ buffer: any, holds: number } | null} */
    let resolved = null;
    /** Read and waiting for a frame. @type {Room[]} */
    const spare = [];
    let closed = false;
    /** Those read now, the first `readCount`. @type {Room[]} */
    const reading = [];
    let readCount = 0;
    const owed = answers.counted('an occlusion count');

    /** Out of those read now, whoever was to be told forgotten. @param {Room} room */
    const readNoMore = room=>{
        const last = reading[--readCount];
        reading[room.at] = last;
        last.at = room.at;
        reading[readCount] = /** @type {any} */ (null);
        room.at = -1;
        room.told = room.failed = room.by = null;
        owed.answered();
        closed && readCount === 0 && leave();
    };
    /** @param {Room} room @param {unknown} why */
    const lost = (room, why)=>{
        // None where the device's loss told it before its map was refused.
        if (room.at >= 0)
        {
            const { failed, by } = room;
            readNoMore(room);
            // A lost device's buffer maps no more.
            room.buffer.destroy();
            /** @type {Failed} */ (failed)(why, by);
        }
    };
    const leave = lossOf(device).watch(message=>{
        const why = new Error(`the GPU was lost before an occlusion count came: ${message}`);
        // Each goes out of the list as it is told, the last taking its place.
        for (let left = readCount; left > 0; left--)
        {
            lost(reading[0], why);
        }
    });
    /** @param {Room} room */
    const came = room=>{
        if (room.at < 0)
        {
            return;
        }
        const { buffer, count, values, joined, told, failed, by } = room;
        readNoMore(room);
        const words = new Uint32Array(buffer.getMappedRange());
        for (let slot = 0; slot < count; slot++)
        {
            values[slot] = words[slot * 2] + words[slot * 2 + 1] * 2 ** 32;
        }
        if (values.length !== count)
        {
            values.length = count;
        }
        const pairs = joined ?? NO_PAIRS;
        for (let at = 0; at < pairs.length; at += 2)
        {
            values[pairs[at]] += values[pairs[at + 1]];
        }
        buffer.unmap();
        if (closed)
        {
            buffer.destroy();
        }
        else
        {
            spare.push(room);
        }
        try
        {
            /** @type {Told} */ (told)(values, by);
        }
        catch (e){
            /** @type {Failed} */ (failed)(e, by);
        }
    };

    /** Apart from `roomFor`, which would make the closures' scope at each call. @param {number} holds */
    const newRoom = holds=>{
        /** @type {Room} */
        const room = { holds, count: 0, values: [], at: -1, told: null, failed: null, by: null,
            joined: undefined, mapped: ()=>came(room), refused: why=>lost(room, why),
            buffer: device.createBuffer({ label: 'occlusion', size: holds * 8,
                usage: usage.MAP_READ | usage.COPY_DST }) };
        return room;
    };
    /** @param {number} count */
    const roomFor = count=>{
        for (let at = spare.length - 1; at >= 0; at--)
        {
            if (spare[at].holds >= count)
            {
                const room = spare[at];
                spare[at] = spare[spare.length - 1];
                spare.pop();
                return room;
            }
        }
        // Those too small for this frame are for the next too.
        spare.pop()?.buffer.destroy();
        let holds = LEAST;
        while (holds < count)
        {
            holds *= 2;
        }
        return newRoom(holds);
    };

    return {
        /** The set every frame's passes count in, a slot a query. */
        set: ()=>set ??= device.createQuerySet({ label: 'occlusion', type: 'occlusion',
            count: most }),

        /**
         * The first `count` slots, put where they can be read once the frame is submitted.
         *
         * @param {any} encoder @param {number} count @returns {Room}
         */
        resolve(encoder, count){
            const room = roomFor(count);
            room.count = count;
            if (!resolved || resolved.holds < room.holds)
            {
                resolved?.buffer.destroy();
                resolved = { holds: room.holds, buffer: device.createBuffer({
                    label: 'occlusion-resolve', size: room.holds * 8,
                    usage: usage.QUERY_RESOLVE | usage.COPY_SRC }) };
            }
            encoder.resolveQuerySet(set, 0, count, resolved.buffer, 0);
            encoder.copyBufferToBuffer(resolved.buffer, 0, room.buffer, 0, count * 8);
            return room;
        },

        /**
         * What the slots of `room` counted, to `told`. Makes nothing but what mapping a buffer
         * does: its promise and the one of its `then`, the range and the view it is read by.
         *
         * @param {Room} room @param {number[] | undefined} joined  pairs: a slot, one added to it
         * @param {Told} told @param {Failed} failed @param {any} [by]
         */
        read(room, joined, told, failed, by){
            room.joined = joined;
            room.told = told;
            room.failed = failed;
            room.by = by;
            room.at = readCount;
            reading[readCount++] = room;
            owed.asked();
            room.buffer.mapAsync(READ).then(room.mapped, room.refused);
        },

        /** The device's memory back; a room still read goes once it is. */
        close(){
            closed = true;
            set?.destroy();
            resolved?.buffer.destroy();
            set = resolved = null;
            spare.splice(0).forEach(({ buffer })=>buffer.destroy());
            readCount === 0 && leave();
        },
    };
}
