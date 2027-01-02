/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a fake GPU's draws read of its vertices and indices, for tests and benches. */

/**
 * What the GPU's draws read of its buffers, those submitted since this was last asked: each buffer
 * with zeros where none of them reads. What no draw reads may wait to be sent: an unlock of a
 * dynamic buffer hands nothing on, each draw says what it needs.
 *
 * @param {any} gpu
 */
export function readsOf(gpu){
    let seen = 0;
    /** @type {any[]} */
    const streams = [];
    /** @type {any} */
    let [indices, pipeline] = [null, null];
    const { reset } = gpu;
    gpu.reset = ()=>{
        seen = 0;
        reset();
    };
    return (/** @type {any[]} */ buffers)=>{
        const held = new Map(buffers.map(buffer=>[buffer, new Uint8Array(buffer.bytes.length)]));
        const take = (/** @type {any} */ buffer, /** @type {number} */ from,
            /** @type {number} */ length)=>
            // Past its end a draw reads nothing of it.
            from < buffer.bytes.length && held.get(buffer)?.set(
                buffer.bytes.subarray(from, from + length), from);
        const vertex = (/** @type {number} */ number, /** @type {number} */ instance)=>{
            const layouts = pipeline?.descriptor.vertex.buffers ?? [];
            for (const [slot, layout] of layouts.entries())
            {
                const stream = streams[slot];
                layout && stream && take(stream.buffer, (stream.offset ?? 0)
                    + (layout.stepMode === 'instance' ? instance : number) * layout.arrayStride,
                layout.arrayStride);
            }
        };
        for (; seen < gpu.calls.length; seen++)
        {
            const call = gpu.calls[seen];
            switch (call.op)
            {
                case 'setPipeline':
                    pipeline = call.pipeline;
                    break;
                case 'setVertexBuffer':
                    streams[call.slot] = call;
                    break;
                case 'setIndexBuffer':
                    indices = call;
                    break;
                case 'draw':
                {
                    const [count, instances = 1, first = 0, instance = 0] = call.args;
                    for (let k = 0; k < count * instances; k++)
                    {
                        vertex(first + k % count, instance + Math.floor(k / count));
                    }
                    break;
                }
                case 'drawIndexed':
                {
                    const [count, instances = 1, first = 0, base = 0, instance = 0] = call.args;
                    const size = indices.format === 'uint32' ? 4 : 2;
                    const { bytes } = indices.buffer;
                    const view = new DataView(bytes.buffer, bytes.byteOffset);
                    for (let k = 0; k < count; k++)
                    {
                        const at = (indices.offset ?? 0) + (first + k) * size;
                        if (at + size > bytes.length)
                        {
                            continue;
                        }
                        take(indices.buffer, at, size);
                        for (let of = 0; of < instances; of++)
                        {
                            vertex(base + (size === 4 ? view.getUint32(at, true)
                                : view.getUint16(at, true)), instance + of);
                        }
                    }
                }
            }
        }
        return [...held].map(([buffer, bytes])=>({ buffer, bytes }));
    };
}
