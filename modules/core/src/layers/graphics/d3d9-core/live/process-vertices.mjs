/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DERR_INVALIDCALL, D3DRTYPE, D3DRS } from '../../d3d9/constants.js';
import { fixedFunctionLayoutOf, fvfOfElements } from '../../d3d9/declaration.js';
import { decodeFvf, POSITION_MASK } from '../../webgpu/internal/vertexformat.js';
import { fvfNaming } from '../../d3d8/process.js';

/** @param {any} device @param {number} index */
function streamOf(device, index){
    /** @type {any} */
    const out = {};
    if (device.GetStreamSource(index, out) || !out.buffer)
    {
        return null;
    }
    const { base, length } = out.buffer;
    out.buffer.release();
    return out.stride > 0 ? {
        base: base + out.offset, stride: out.stride,
        length: length - out.offset,
    } : null;
}

/** @param {any} device */
function sourceOf(device){
    /** @type {any} */
    const out = {};
    device.GetVertexDeclaration(out);
    const decl = out.declaration;
    if (!decl)
    {
        return null;
    }
    try
    {
        const fvf = decl.fvf || fvfOfElements(decl.elements);
        return fvf ? decodeFvf(fvf).attributes.map(a=>({ ...a, stream: 0 }))
            : fixedFunctionLayoutOf(decl)?.attributes;
    }
    finally
    {
        decl.release();
    }
}

// The command area belongs to this synchronous call. Each descriptor holds
// source byte offset and step, destination word offset + 1 and component count.
// No caller-controlled address is handed to WebAssembly.
const HEADER = 20 * 4 * 4;
/** @param {any} format */
const components = format=>format === 'float32' ? 1 : Number(format.slice(-1));

/** @param {any} device @param {any} guest @param {any} probe @param {any} identify */
export function processOnCpu(device, guest, probe, identify){
    return (/** @type {number} */ start, /** @type {number} */ index, /** @type {number} */ count, /** @type {any} */ destination, /** @type {any} */ declaration, /** @type {number} */ flags)=>{
        if (!guest || destination?.type !== D3DRTYPE.VERTEXBUFFER || probe.boundShader(false))
        {
            return D3DERR_INVALIDCALL;
        }
        const attrs = sourceOf(device);
        const source = attrs && fvfNaming(attrs);
        const target = declaration ? declaration.fvf || fvfOfElements(declaration.elements)
            : destination.fvf ?? 0;
        if (!source || !(target & POSITION_MASK))
        {
            return D3DERR_INVALIDCALL;
        }
        const from = decodeFvf(source), to = decodeFvf(target);
        start >>>= 0;
        index >>>= 0;
        count >>>= 0;
        const end = (index + count) * to.stride;
        if (from.preTransformed || end > destination.length)
        {
            return D3DERR_INVALIDCALL;
        }
        const streams = new Map();
        for (const { stream } of attrs)
        {
            if (streams.has(stream))
            {
                continue;
            }
            const item = streamOf(device, stream);
            if (!item || (start + count) * item.stride > item.length)
            {
                return D3DERR_INVALIDCALL;
            }
            streams.set(stream, { ...item, lo: Infinity, hi: 0 });
        }
        if (!count)
        {
            return 0;
        }
        const input = probe.input;
        const header = new Uint32Array(input.buffer, input.byteOffset, HEADER / 4);
        header.fill(0);
        /** @type {any} */
        const originals = new Map(attrs.map(a=>[a.name, a]));
        /** @type {any} */
        const targets = new Map(to.attributes.map(a=>[a.name, a]));
        /** @type {any[]} */
        const fields = [];
        const copy = !(flags & 1);
        const lit = probe.numericState(0, 0, D3DRS.LIGHTING) !== 0;
        const blend = probe.numericState(0, 0, D3DRS.VERTEXBLEND);
        const weights = blend >= 1 && blend <= 3 ? Math.min(blend, from.blendWeights || 3) : 0;

        /** @param {number} slot @param {string} name @param {number} size */
        function field(slot, name, size, read = true, skip = 0){
            const dest = targets.get(name);
            header[slot*4+2] = dest ? dest.offset / 4 + 1 : 0;
            header[slot*4+3] = size;
            const attr = originals.get(name);
            if (!attr || !read || !size)
            {
                return;
            }
            const stream = streams.get(attr.stream);
            const offset = attr.offset + skip;
            stream.lo = Math.min(stream.lo, offset);
            stream.hi = Math.max(stream.hi, offset + 4*size);
            header[slot*4+1] = stream.stride;
            fields.push({ slot, stream, offset });
        }
        field(0, 'position', 3);
        field(1, from.blendWeights ? 'blendWeight' : 'position', weights, true,
            from.blendWeights ? 0 : 12);
        field(2, 'normal', 3, lit || (copy && targets.has('normal')));
        field(3, 'diffuse', 1);
        field(4, 'specular', 1);
        const shared = copy ? Math.min(from.texCoordSets, to.texCoordSets) : 0;
        for (let i = 0; i < shared; i++)
        {
            const name = 'texCoord'+i;
            field(5+i, name, Math.min(components(originals.get(name).format),
                components(targets.get(name).format)));
        }

        // Preserve the write footprint as well as the bytes. A stream can
        // contain padding, point size, extra texture components, or fields
        // that DONOTCOPYDATA tells us not to write at all.
        const writes = [[0, to.preTransformed ? 16 : 12]];
        for (let slot = 2; slot < 20; slot++)
        {
            const dest = header[slot*4+2];
            const color = slot === 3 || slot === 4;
            if (dest && (color ? lit || copy : copy && fields.some(f=>f.slot === slot)))
            {
                const begin = (dest-1)*4;
                writes.push([begin, begin+4*header[slot*4+3]]);
            }
        }
        writes.sort((a, b)=>a[0]-b[0]);
        const ranges = [];
        for (const range of writes)
        {
            const previous = ranges.at(-1);
            if (previous?.[1] === range[0])
            {
                previous[1] = range[1];
            }
            else
            {
                ranges.push(range);
            }
        }
        const full = ranges.length === 1 && ranges[0][1] === to.stride;
        const at = index * to.stride;
        const outputBase = destination.base + at;
        const extra = !to.preTransformed && end + to.stride <= destination.length;
        const reads = [...streams.values()].filter(s=>s.hi > 0);
        let room = input.length - HEADER - to.stride;
        let step = to.stride;
        for (const s of reads)
        {
            const reach = (start + count - 1) * s.stride + s.hi;
            if (reach > s.length)
            {
                return D3DERR_INVALIDCALL;
            }
            s.first = s.base + start*s.stride + s.lo;
            s.size = s.hi - s.lo;
            room -= s.size + 3;
            step += s.stride;
        }
        if (room < 0)
        {
            return D3DERR_INVALIDCALL;
        }
        const chunk = 1 + Math.floor(room / step);
        // Preserve the JS reference's read-before-write semantics if an
        // in-place conversion crosses a chunk boundary.
        for (const s of reads)
        {
            const size = (count - 1)*s.stride + s.size;
            if (chunk < count && s.first < destination.base + end && s.first + size > outputBase)
            {
                s.saved = guest.snapshot(s.first, size).slice();
            }
        }
        for (let k=0; k<count; k+=chunk)
        {
            const n = Math.min(chunk, count-k);
            let cursor = HEADER;
            for (const s of reads)
            {
                const offset = k*s.stride, size = (n-1)*s.stride + s.size;
                s.cursor = cursor;
                if (s.saved)
                {
                    input.set(s.saved.subarray(offset, offset+size), cursor);
                }
                else
                {
                    guest.snapshot(s.first+offset, size, input, cursor);
                }
                cursor = (cursor+size+3) & ~3;
            }
            for (const { slot, stream, offset } of fields)
            {
                header[slot*4] = stream.cursor + offset - stream.lo;
            }
            const base = outputBase + k*to.stride;
            const bytes = n*to.stride;
            if (probe.processVertices(n, to.stride/4, cursor/4, flags, +to.preTransformed))
            {
                return D3DERR_INVALIDCALL;
            }
            if (full)
            {
                guest.setBytes(base, input.subarray(cursor, cursor+bytes));
            }
            else
            {
                for (let i=0; i<bytes; i+=to.stride)
                {
                    for (const [first, last] of ranges)
                    {
                        guest.setBytes(base+i+first, input.subarray(cursor+i+first, cursor+i+last));
                    }
                }
            }
        }
        if (extra)
        {
            guest.setBytes(destination.base+end, input.subarray(0, 4));
        }
        if (!identify)
        {
            return 0;
        } // Recording lends these bytes to the played device.

        // A non-dynamic buffer can already have a complete GPU mirror.
        // Refresh the written range even when no new lend accompanies a draw.
        const id = identify(destination);
        const size = end - at + (extra ? 4 : 0);
        const bytes = probe.lock(id, at, size, 0, destination.base);
        try
        {
            guest.snapshot(outputBase, size, bytes, 0);
        }
        finally
        {
            probe.unlock(id, destination.base);
        }
        return 0;
    };
}
