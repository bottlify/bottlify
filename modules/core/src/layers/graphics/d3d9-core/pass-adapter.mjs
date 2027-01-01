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
    let left;
    /** @type {any} */
    let top;
    /** @type {any} */
    let width;
    /** @type {any} */
    let height;
    /** @type {any} */
    let near;
    /** @type {any} */
    let far;
    /** @type {any} */
    let x;
    /** @type {any} */
    let y;
    /** @type {any} */
    let w;
    /** @type {any} */
    let h;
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
            pipeline = stencil = index = left = x = undefined;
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
         * @param {number} a @param {number} b @param {number} c @param {number} d
         * @param {number} min @param {number} max
         */
        setViewport(a, b, c, d, min, max){
            if (left === a && top === b && width === c && height === d && near === min
                && far === max)
            {
                stats.gpuSkipped++;
                return;
            }
            pass.setViewport(a, b, c, d, min, max);
            left = a;
            top = b;
            width = c;
            height = d;
            near = min;
            far = max;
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
