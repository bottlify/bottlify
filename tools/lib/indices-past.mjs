/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The draws by index that reach past their vertices, counted on the fake GPU, whose buffers hold
 * their bytes. A device answers such a vertex with zeros or another's, and the draw goes on.
 * Safari 26 drops the draw, and then every draw from that index buffer until it is written again
 * (`webkit-probe/index-order.html`, d), so those are counted too.
 */

const SIZES = { float32: 4, float32x2: 8, float32x3: 12, float32x4: 16, uint32: 4, sint32: 4,
    uint32x2: 8, uint32x3: 12, uint32x4: 16, sint32x2: 8, sint32x3: 12, sint32x4: 16 };
/** @param {string} format  a vertex format @returns {number} its bytes */
const sizeOf = format=>{
    const named = /** @type {Record<string, number>} */ (SIZES)[format];
    const [, bits, count = '1'] = /(\d+)(?:x(\d))?/.exec(format) ?? [];
    return named ?? (format === 'unorm10-10-10-2' || format === 'unorm8x4-bgra' ? 4
        : Number(bits) / 8 * Number(count));
};

/**
 * Watches what a fake device draws from here on.
 *
 * @param {{ device: any, queue: any }} gpu
 * @returns {{ draws: number, past: number, after: number, buffers: Set<any>, farthest: string }}
 *     filled as the draws are submitted: those by index, those with an index past the vertices,
 *     and the good ones from a buffer one of those read since it was last written
 */
export function watchIndices({ device, queue }){
    const counts = { draws: 0, past: 0, after: 0, buffers: new Set(), farthest: '' };
    /** How often each buffer was written, and as which its indices were last looked through.
     * @type {WeakMap<any, { writes: number, spoilt: number, highest: Map<string, number> }>} */
    const known = new WeakMap();
    /** @param {any} buffer */
    const of = buffer=>{
        let one = known.get(buffer);
        if (one === undefined)
        {
            one = { writes: 0, spoilt: -1, highest: new Map() };
            known.set(buffer, one);
        }
        return one;
    };
    /** @param {any} buffer */
    const written = buffer=>{
        const one = of(buffer);
        one.writes++;
        one.highest.clear();
    };
    /** @param {any} draw @returns {number} the highest index it reads, -1 for none */
    const highestOf = ({ buffer, format, offset, first, count, strip })=>{
        const key = `${format}${offset}/${first}/${count}${strip}`;
        const { highest } = of(buffer);
        let most = highest.get(key);
        if (most === undefined)
        {
            const wide = format === 'uint32';
            const from = offset + first * (wide ? 4 : 2);
            const view = new DataView(buffer.bytes.buffer, buffer.bytes.byteOffset,
                buffer.bytes.byteLength);
            most = -1;
            for (let k = 0; k < count && from + (k + 1) * (wide ? 4 : 2) <= view.byteLength; k++)
            {
                const index = wide ? view.getUint32(from + k * 4, true)
                    : view.getUint16(from + k * 2, true);
                // A strip's restart names no vertex.
                if (!strip || index !== (wide ? 0xffffffff : 0xffff))
                {
                    most = Math.max(most, index);
                }
            }
            highest.set(key, most);
        }
        return most;
    };
    /** @param {any} draw @returns {number} the vertices every buffer of it has */
    const verticesOf = ({ layouts, slots })=>{
        let least = Infinity;
        layouts.forEach((/** @type {any} */ layout, /** @type {number} */ slot)=>{
            const bound = slots[slot];
            if (!layout || layout.stepMode === 'instance' || !(layout.arrayStride > 0) || !bound)
            {
                return;
            }
            const last = Math.max(0, ...layout.attributes.map((/** @type {any} */ one)=>
                one.offset + sizeOf(one.format)));
            const room = bound.buffer.bytes.length - bound.offset - last;
            least = Math.min(least, room < 0 ? 0 : Math.floor(room / layout.arrayStride) + 1);
        });
        return least;
    };
    /** @type {WeakMap<any, any[]>} */
    const drawn = new WeakMap();
    const { createCommandEncoder } = device;
    device.createCommandEncoder = (/** @type {any} */ given)=>{
        const encoder = createCommandEncoder.call(device, given);
        /** @type {any[]} */
        const calls = [];
        drawn.set(encoder, calls);
        const { beginRenderPass, copyBufferToBuffer } = encoder;
        encoder.copyBufferToBuffer = (/** @type {any[]} */ ...args)=>{
            calls.push({ copied: args[2] });
            return copyBufferToBuffer.apply(encoder, args);
        };
        encoder.beginRenderPass = (/** @type {any} */ descriptor)=>{
            const pass = beginRenderPass.call(encoder, descriptor);
            /** @type {any} */
            let pipeline = null;
            /** @type {any} */
            let indices = null;
            /** @type {any[]} */
            const slots = [];
            const { setPipeline, setVertexBuffer, setIndexBuffer, drawIndexed } = pass;
            pass.setPipeline = (/** @type {any} */ one)=>{
                pipeline = one;
                return setPipeline.call(pass, one);
            };
            /** @param {number} slot @param {any} buffer @param {number} [offset] */
            const vertexBuffer = (slot, buffer, offset = 0)=>{
                slots[slot] = buffer && { buffer, offset };
                return setVertexBuffer.call(pass, slot, buffer, offset);
            };
            /** @param {any} buffer @param {string} format @param {number} [offset] */
            const indexBuffer = (buffer, format, offset = 0)=>{
                indices = { buffer, format, offset };
                return setIndexBuffer.call(pass, buffer, format, offset);
            };
            pass.setVertexBuffer = vertexBuffer;
            pass.setIndexBuffer = indexBuffer;
            pass.drawIndexed = (/** @type {number[]} */ ...args)=>{
                const [count, , first = 0, base = 0] = args;
                const { vertex, primitive } = pipeline?.descriptor ?? {};
                calls.push({ ...indices, count, first, base, slots: slots.slice(),
                    layouts: vertex?.buffers ?? [],
                    strip: Boolean(primitive?.topology?.endsWith('strip')) });
                return drawIndexed.apply(pass, args);
            };
            return pass;
        };
        return encoder;
    };
    const { writeBuffer, submit } = queue;
    queue.writeBuffer = (/** @type {any[]} */ ...args)=>{
        written(args[0]);
        return writeBuffer.apply(queue, args);
    };
    queue.submit = (/** @type {any[]} */ buffers)=>{
        // Looked at before the copies of the same submit land, but for those made ahead of the
        // draws, which stand in a command buffer before theirs.
        const looked = buffers.map(({ encoder })=>drawn.get(encoder) ?? []);
        const answer = submit.call(queue, buffers);
        for (const call of looked.flat())
        {
            if (call.copied)
            {
                written(call.copied);
                continue;
            }
            counts.draws++;
            const one = of(call.buffer);
            const highest = highestOf(call);
            const vertices = verticesOf(call);
            if (highest >= 0 && highest + call.base >= vertices)
            {
                counts.past++;
                counts.buffers.add(call.buffer);
                counts.farthest ||= `index ${highest} with base ${call.base} of ${vertices}`
                    + ` vertices, in "${call.buffer.descriptor?.label}"`;
                one.spoilt = one.writes;
            }
            else if (one.spoilt === one.writes)
            {
                counts.after++;
            }
        }
        return answer;
    };
    return counts;
}

/** @param {ReturnType<typeof watchIndices>} counts @returns {string} */
export const indicesLine = ({ draws, past, after, buffers, farthest })=>(draws === 0
    ? 'indices past the vertices: not measured, nothing was drawn by index'
    : `indices past the vertices: ${past} of ${draws} draws by index, from ${buffers.size}`
        + ` buffers; ${after} good draws after them from the same buffers, unwritten since`
        + (past > 0 ? `; the first: ${farthest}` : ''));
