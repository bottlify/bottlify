/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Where each is in the words set last. */
const VIEW = 0, BOX = 6, COLOUR = 10, STENCIL = 11;

/** Suppress identical WebGPU state changes within one series of draws.
 * Compare GPU objects, never the reusable integer handles. A pipeline switch
 * preserves bound groups. Dynamic offsets are values in a shared scratch array.
 *
 * @param {any} stats
 */
export function passState(stats){
    /** @type {any} */
    let pass;
    /** @type {any} */
    let pipeline;
    /** @type {any} */
    let index;
    /** @type {any} */
    let format;
    /** @type {any} */
    let start;
    // What was set last, as the words it came by: a fraction kept as a number is made anew each
    // time. A bit says that the pass has it.
    const last = new Int32Array(12);
    // And the stencil reference the pass's draws go by, and how many slots have a stream.
    let known = 0, reference = 0, used = 0;
    /** Whether the pass has these words at a place of `last` already; it has them from now on.
     * @param {number} place @param {Int32Array} words @param {number} at @param {number} count */
    const has = (place, words, at, count)=>{
        let same = (known & 1 << place) !== 0;
        for (let k = 0; k < count; k++)
        {
            same &&= last[place + k] === words[at + k];
            last[place + k] = words[at + k];
        }
        known |= 1 << place;
        stats[same ? 'gpuSkipped' : 'gpuSets']++;
        return same;
    };
    const blend = { r: 0, g: 0, b: 0, a: 0 };
    const groups = [null, null, null];
    const uniform = new Uint32Array(3), second = new Uint32Array(3);
    const streams = Array(16).fill(null);
    const offsets = new Uint32Array(16);
    stats.gpuSets = stats.gpuSkipped = 0;
    return {
        /** @param {any} next */
        begin(next){
            pass = next;
            // A clear among its draws begins what is known anew, and no pass.
            reference = next ? reference : 0;
            pipeline = index = undefined;
            known = 0;
            groups[0] = groups[1] = groups[2] = null;
            while (used)
            {
                streams[--used] = null;
            }
        },
        /** @param {any} next */
        setPipeline(next){
            if (next === pipeline)
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setPipeline(next);
            pipeline = next;
            stats.gpuSets++;
        },
        /** Whether the pass was given a stencil reference that a new one has not. */
        referenced: ()=>reference !== 0,
        /** @param {Int32Array} words @param {number} at */
        setStencilReference(words, at){
            has(STENCIL, words, at, 1) || pass.setStencilReference(reference = words[at]);
        },
        /**
         * @param {Int32Array} words  the box, then the depths as the same words of `floats`
         * @param {Float32Array} floats @param {number} at
         */
        setViewport(words, floats, at){
            has(VIEW, words, at, 6) || pass.setViewport(words[at], words[at + 1], words[at + 2],
                words[at + 3], floats[at + 4], floats[at + 5]);
        },
        /** @param {Int32Array} words @param {number} at */
        setScissorRect(words, at){
            has(BOX, words, at, 4) || pass.setScissorRect(words[at], words[at + 1], words[at + 2],
                words[at + 3]);
        },
        /** @param {Int32Array} words @param {number} at  where a D3DCOLOR is */
        setBlendColour(words, at){
            if (!has(COLOUR, words, at, 1))
            {
                blend.r = (words[at] >> 16 & 255) / 255;
                blend.g = (words[at] >> 8 & 255) / 255;
                blend.b = (words[at] & 255) / 255;
                blend.a = (words[at] >>> 24) / 255;
                pass.setBlendConstant(blend);
            }
        },
        /**
         * @param {number} slot @param {any} group @param {Uint32Array} [dynamic]
         * @param {number} [from] @param {number} [count]
         */
        setBindGroup(slot, group, dynamic, from = 0, count = 1){
            if (groups[slot] === group && (!dynamic || uniform[slot] === dynamic[from]
                && (count < 2 || second[slot] === dynamic[from + 1])))
            {
                stats.gpuSkipped++;
                return;
            }
            if (dynamic)
            {
                pass.setBindGroup(slot, group, dynamic, from, count);
                uniform[slot] = dynamic[from];
                second[slot] = dynamic[from + 1];
            }
            else
            {
                pass.setBindGroup(slot, group);
            }
            groups[slot] = group;
            stats.gpuSets++;
        },
        /** @param {number} slot @param {any} buffer @param {number} offset */
        setVertexBuffer(slot, buffer, offset){
            if (streams[slot] === buffer && offsets[slot] === offset)
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setVertexBuffer(slot, buffer, offset);
            streams[slot] = buffer;
            offsets[slot] = offset;
            if (slot >= used)
            {
                used = slot + 1;
            }
            stats.gpuSets++;
        },
        /** @param {any} buffer @param {string} type @param {number} at */
        setIndexBuffer(buffer, type, at){
            if (buffer === index && type === format && at === start)
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setIndexBuffer(buffer, type, at);
            index = buffer;
            format = type;
            start = at;
            stats.gpuSets++;
        },
    };
}
