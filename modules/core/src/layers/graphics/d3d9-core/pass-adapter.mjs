/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Suppress identical WebGPU state changes within one series of draws.
 * Compare GPU objects, never the reusable integer handles. A pipeline switch
 * preserves bound groups. Dynamic offsets are values in a shared scratch array.
 */
export function passState(stats){
    let pass;
    let pipeline, stencil, index, format, start;
    let left, top, width, height, near, far, x, y, w, h;
    const groups = [null, null, null];
    const uniform = new Uint32Array(2);
    const streams = Array(16).fill(null);
    const offsets = new Uint32Array(16);
    let used = 0;
    stats.gpuSets = stats.gpuSkipped = 0;
    return {
        begin(next){
            pass = next;
            pipeline = stencil = index = left = x = undefined;
            groups[0] = groups[1] = groups[2] = null;
            while (used)
            {
                streams[--used] = null;
            }
        },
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
        setBindGroup(slot, group, dynamic, from, count){
            if (groups[slot] === group && (!dynamic || uniform[slot] === dynamic[from]))
            {
                stats.gpuSkipped++;
                return;
            }
            if (dynamic)
            {
                pass.setBindGroup(slot, group, dynamic, from, count);
                uniform[slot] = dynamic[from];
            }
            else
            {
                pass.setBindGroup(slot, group);
            }
            groups[slot] = group;
            stats.gpuSets++;
        },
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
