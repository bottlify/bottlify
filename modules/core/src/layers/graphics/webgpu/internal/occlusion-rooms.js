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

/** `GPUMapMode.READ`. */
const READ = 0x0001;
/** The least a buffer holds, in queries. */
const LEAST = 32;
/** @type {readonly number[]} */
const NONE = Object.freeze([]);

/** @typedef {{ buffer: any, holds: number, count: number, values: number[],
 *     joined: number[] }} Room */

/**
 * @param {Object} given
 * @param {any} given.device @param {any} given.usage  the backend's `BufferUsage`
 * @param {ReturnType<typeof import('./device-answers.js').createDeviceAnswers>} given.answers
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

    /** @param {number} count */
    const roomFor = count=>{
        let holds = LEAST;
        while (holds < count)
        {
            holds *= 2;
        }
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
        return { holds, count: 0, values: [], joined: [],
            buffer: device.createBuffer({ label: 'occlusion', size: holds * 8,
                usage: usage.MAP_READ | usage.COPY_DST }) };
    };

    return {
        /** The set every frame's passes count in, a slot a query. */
        set: ()=>set ??= device.createQuerySet({ label: 'occlusion', type: 'occlusion',
            count: most }),

        /**
         * The first `count` slots, put where they can be read once the frame is submitted.
         *
         * @param {any} encoder @param {number} count
         * @param {readonly number[]} [joined]  pairs of slots, the second's count the first's too
         * @returns {Room}
         */
        resolve(encoder, count, joined = NONE){
            const room = roomFor(count);
            room.count = count;
            room.joined.length &&= 0;
            for (let at = 0; at < joined.length; at++)
            {
                room.joined[at] = joined[at];
            }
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
         * What each slot counted, in the room's one list: read before anything else is awaited,
         * as the next frame that takes the room writes it over.
         *
         * @param {Room} room @returns {Promise<number[]>}
         */
        async read(room){
            const { buffer, count, values } = room;
            try
            {
                await answers.of(buffer.mapAsync(READ), 'what is read back');
            }
            catch (e){
                // A lost device answers none, and its buffer maps no more.
                buffer.destroy();
                throw e;
            }
            const words = new Uint32Array(buffer.getMappedRange());
            for (let slot = 0; slot < count; slot++)
            {
                values[slot] = words[slot * 2] + words[slot * 2 + 1] * 2 ** 32;
            }
            if (values.length !== count)
            {
                values.length = count;
            }
            for (let at = 0; at < room.joined.length; at += 2)
            {
                values[room.joined[at]] += values[room.joined[at + 1]];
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
            return values;
        },

        /** The device's memory back; a room still read goes once it is. */
        close(){
            closed = true;
            set?.destroy();
            resolved?.buffer.destroy();
            set = resolved = null;
            spare.splice(0).forEach(({ buffer })=>buffer.destroy());
        },
    };
}
