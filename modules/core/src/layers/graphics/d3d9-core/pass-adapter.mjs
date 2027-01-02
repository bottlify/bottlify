/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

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
    let stencil;
    /** @type {any} */
    let index;
    /** @type {any} */
    let format;
    /** @type {any} */
    let start;
    /** @type {any} */
    let x;
    /** @type {any} */
    let y;
    /** @type {any} */
    let w;
    /** @type {any} */
    let h;
    // What was set, as the words it came by: a fraction kept as a number is made anew each time.
    const view = new Int32Array(6), colour = new Int32Array(1);
    let viewed = false, coloured = false;
    const blend = { r: 0, g: 0, b: 0, a: 0 };
    const groups = [null, null, null];
    const uniform = new Uint32Array(3), second = new Uint32Array(3);
    const streams = Array(16).fill(null);
    const offsets = new Uint32Array(16);
    let used = 0;
    stats.gpuSets = stats.gpuSkipped = 0;
    return {
        /** @param {any} next */
        begin(next){
            pass = next;
            pipeline = stencil = index = x = undefined;
            viewed = coloured = false;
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
        referenced: ()=>!!stencil,
        /** @param {number} value */
        setStencilReference(value){
            if (stencil === value)
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setStencilReference(value);
            stencil = value;
            stats.gpuSets++;
        },
        /**
         * @param {Int32Array} words  the box, then the depths as the same words of `floats`
         * @param {Float32Array} floats @param {number} at
         */
        setViewport(words, floats, at){
            if (viewed && view[0] === words[at] && view[1] === words[at + 1]
                && view[2] === words[at + 2] && view[3] === words[at + 3]
                && view[4] === words[at + 4] && view[5] === words[at + 5])
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setViewport(words[at], words[at + 1], words[at + 2], words[at + 3],
                floats[at + 4], floats[at + 5]);
            for (let k = 0; k < 6; k++)
            {
                view[k] = words[at + k];
            }
            viewed = true;
            stats.gpuSets++;
        },
        /** @param {Int32Array} words @param {number} at  where a D3DCOLOR is */
        setBlendColour(words, at){
            if (coloured && colour[0] === words[at])
            {
                stats.gpuSkipped++;
                return;
            }
            const value = colour[0] = words[at];
            blend.r = (value >> 16 & 255) / 255;
            blend.g = (value >> 8 & 255) / 255;
            blend.b = (value & 255) / 255;
            blend.a = (value >>> 24) / 255;
            pass.setBlendConstant(blend);
            coloured = true;
            stats.gpuSets++;
        },
        /** @param {number} a @param {number} b @param {number} c @param {number} d */
        setScissorRect(a, b, c, d){
            if (x === a && y === b && w === c && h === d)
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setScissorRect(a, b, c, d);
            x = a;
            y = b;
            w = c;
            h = d;
            stats.gpuSets++;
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
