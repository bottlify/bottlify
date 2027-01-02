/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { attach } from '../legacy.mjs';
import { D3D7_COMMANDS } from '../../d3d7/commands.js';
import { d3dFormatOf } from '../../d3d7/device.js';
import { DDERR_INVALIDPARAMS } from '../../d3d7/constants.js';
import { D3DFMT, FORMAT_INFO } from '../../d3d9/constants.js';
import { DDCKEY_SRCBLT, DDSCAPS_3DDEVICE, DDSCAPS_TEXTURE } from '../../ddraw/constants.js';
import { commandSlot } from '../../d3d9/commands.js';
import { DEPTH_WRITE_SHADER, depthWriteBuffer, depthHasStencil }
    from '../../webgpu/internal/depth.js';
import { unpackDepths, writeDepths } from '../../d3d7/depth.js';
import { GuestSpan, putBytes } from '../../internal/guest-span.js';
import { after } from './resources.mjs';

/** @param {any} services @param {any} create */
export function sevenServices(services, create){
    // playedDirect3D7 supplies the memory port after opening its transport.
    const devices = new Set(), open = new Set();
    const bufferWriter = {
        /** @param {any} vb @param {number} at @param {number} n @param {number} flags */
        lockBuffer(vb, at, n, flags){
            for (const storage of devices)
            {
                storage(vb).locked(at, n, flags);
            }
        },
        /** @param {any} vb */
        unlockBuffer(vb){
            for (const storage of devices)
            {
                storage(vb).unlocked();
            }
        },
    };
    return { ...services, backend: undefined, bufferWriter,
        close: ()=>open.forEach(close=>close()),
        /** @param {any} options @param {any} device @param {any} target
         * @param {any} depthOf @param {any} draw */
        attachRust(options, device, target, depthOf, draw, legacy = false){
            const depth = depthOf(target);
            const settings = { backBufferWidth: target.width, backBufferHeight: target.height,
                enableAutoDepthStencil: !!depth,
                autoDepthStencilFormat: depth && (d3dFormatOf(depth.pixelFormat) ?? D3DFMT.D16) };
            const on = { ...options, backend: services.backend, devices, legacy, open };
            attach(on, create, device, settings,
                (/** @type {any} */ probe, /** @type {any} */ memory)=>
                    surfaces(on, device, target, depthOf, draw, probe, memory));
        },
    };
}

/** @param {any} on @param {any} device @param {any} initial @param {any} depthOf
 * @param {any} draw @param {any} probe @param {any} memory */
function surfaces(on, device, initial, depthOf, draw, probe, memory){
    const { guest, backend } = on;
    const known = new WeakMap();
    const images = new Map();
    const colors = new Map();
    const depths = new Map();
    const buffers = new Map();
    let next = 0;
    let target = initial;
    let address = target.buffer;
    let zAddress = depthOf(target)?.buffer;
    const color = ++next;
    const z = zAddress ? ++next : 0;
    probe.setDefaultSurfaces(color, z, d3dFormatOf(target.pixelFormat) ?? 0);
    on.legacy && probe.legacyNormals();
    colors.set(address, color);
    if (z)
    {
        depths.set(zAddress, z);
    }

    /** @param {any} surface */
    function texture(surface){
        let owner = surface;
        while (owner.mipAbove)
        {
            owner = owner.mipAbove;
        }
        let item = known.get(owner);
        if (!item)
        {
            const format = d3dFormatOf(owner.pixelFormat);
            if (format === null)
            {
                throw new Error('Unsupported DirectDraw texture format');
            }
            const levels = [];
            for (let level = owner; level; level = level.mipNext)
            {
                levels.push(level);
            }
            const id = ++next;
            const usage = owner.caps & DDSCAPS_3DDEVICE ? 1 : 0;
            probe.createTexture(id, owner.width, owner.height, levels.length, usage, format, 0);
            item = { id, format, levels, owner, usage, key: null,
                seen: levels.map(level=>level.uniquenessValue()),
                bases: levels.map(level=>level.buffer) };
            known.set(owner, item);
            images.set(id, item);
        }
        return item;
    }

    /** @param {any} owner */
    function identify(owner){
        if (!owner.stride)
        {
            if (!device.sampled(owner))
            {
                return 0;
            }
            const item = texture(owner);
            refreshTexture(owner);
            return item.id;
        }
        const current = buffers.get(owner);
        if (!current)
        {
            const id = ++next;
            probe.createVertexBuffer(id, owner.length, 0, owner.fvf, 0);
            probe.addStorage(id, owner.base, true);
            memory.add(id, owner.base, owner.length, true);
            const mirror = { base: owner.base, length: owner.length, id };
            memory.attach(probe, mirror, id);
            buffers.set(owner, mirror);
            return id;
        }
        return current.id;
    }

    // Consume the loan before Unlock returns. A later draw may have no loan at all.
    function storage(/** @type {any} */ owner){
        if (!buffers.has(owner))
        {
            identify(owner);
        }
        return buffers.get(owner);
    }
    on.devices.add(storage);

    /** @param {any} surface @param {boolean} depth */
    function surfaceId(surface, depth){
        if (!surface)
        {
            return 0;
        }
        const table = depth ? depths : colors;
        const previous = table.get(surface.buffer);
        if (previous)
        {
            return previous;
        }
        const id = ++next;
        const format = d3dFormatOf(surface.pixelFormat);
        if (depth)
        {
            probe.createDepthStencilSurface(id, surface.width, surface.height,
                format ?? D3DFMT.D16);
        }
        else if (surface.caps & DDSCAPS_TEXTURE)
        {
            const item = texture(surface);
            probe.getSurfaceLevel(id, item.id, item.levels.indexOf(surface));
        }
        else
        {
            probe.createRenderTarget(id, surface.width, surface.height, format);
        }
        table.set(surface.buffer, id);
        return id;
    }

    // Flip changes the allocation behind a surface while the old address
    // remains presentable. Both addresses keep their own render target.
    function bind(){
        const depth = depthOf(target);
        const id = surfaceId(target, false);
        const ds = surfaceId(depth, true);
        const words = new Uint32Array(probe.input.buffer, probe.input.byteOffset, 7);
        words.set([commandSlot('SetRenderTarget'), 16, 0, id,
            commandSlot('SetDepthStencilSurface'), 12, ds]);
        probe.replay(28);
        address = target.buffer;
        zAddress = depth?.buffer;
    }
    function refresh(){
        if (target.buffer !== address || depthOf(target)?.buffer !== zAddress)
        {
            bind();
        }
        device.boundTextures.forEach(refreshTexture);
    }
    /** @param {any} surface */
    function refreshTexture(surface){
        const item = texture(surface);
        const key = item.owner.getColorKey(DDCKEY_SRCBLT).key?.low ?? null;
        if (item.key !== key)
        {
            probe.setImageKey(item.id, key);
            item.key = key;
        }
        if (item.usage)
        {
            return;
        }
        for (let i = 0; i < item.levels.length; i++)
        {
            const level = item.levels[i];
            const value = level.uniquenessValue();
            if (value !== item.seen[i] || item.bases[i] !== level.buffer)
            {
                item.seen[i] = value;
                item.bases[i] = level.buffer;
                probe.invalidateTexture(item.id, i, 0);
            }
        }
    }

    /** @param {number} id @param {number} i */
    function readTexture(id, i){
        const item = images.get(id);
        const level = item.levels[i];
        const info = /** @type {any} */ (FORMAT_INFO[item.format]);
        const rows = Math.ceil(level.height / (info.blockSize ?? 1));
        const last = info.blockBytes ? Math.ceil(level.width / info.blockSize) * info.blockBytes
            : level.width * info.bytesPerPixel;
        const pitch = level.pitch;
        const bytes = guest.view(level.buffer, (rows - 1) * pitch + last, pitch, last);
        return { bytes, pitch };
    }
    const pipelines = new Map();
    /** @param {any} s @param {number} id */
    async function readDepth(s, id){
        const gpu = probe.depthTexture(id);
        const built = await backend.depthPipelines(gpu.format);
        pipelines.set(gpu.format, built);
        const frame = backend.beginFrame({ cut: null });
        const read = frame.readDepth({ texture: gpu, width: s.width, height: s.height }, built,
            (/** @type {Float32Array} */ values, /** @type {Uint8Array | null} */ stencil)=>
                writeDepths(guest, s.buffer, s, s.pixelFormat, values, stencil));
        frame.end();
        await read();
    }
    /** @param {any} s */
    function readBack(s){
        const depth = depths.get(s.buffer);
        if (depth)
        {
            return readDepth(s, depth);
        }
        const id = colors.get(s.buffer);
        if (!id)
        {
            return null;
        }
        // cold: a whole picture read back, for which the program waits.
        return probe.readTarget(id, backend, s.width, s.height, null,
            (/** @type {Uint8Array} */ pixels)=>probe.writeTarget(pixels, guest, s.buffer,
                { Width: s.width, Height: s.height, Format: d3dFormatOf(s.pixelFormat) }));
    }
    /** @param {any} s */
    function written(s){
        const depth = depths.get(s.buffer);
        if (depth)
        {
            const gpu = probe.depthTexture(depth);
            const data = depthWriteBuffer(s.width, s.width * s.height, depthHasStencil(gpu.format));
            const span = new GuestSpan(guest, s.buffer, s.pitch * s.height);
            unpackDepths(span, s, s.pixelFormat, data);
            let built = pipelines.get(gpu.format);
            if (!built)
            {
                // A write-only lock has no earlier, awaitable read. Its upload must
                // already be on the queue when the next draw arrives.
                built = writeOnly(on.gpuDevice, gpu.format);
                pipelines.set(gpu.format, built);
            }
            const frame = backend.beginFrame({ cut: null });
            frame.writeDepth({ texture: gpu, width: s.width, height: s.height }, data.words, built);
            frame.end();
            return;
        }
        const id = colors.get(s.buffer);
        if (id)
        {
            probe.updateSurface(id, d3dFormatOf(s.pixelFormat), 0, 0, s.width, s.height,
                guest, s.buffer, s.pitch);
        }
    }
    /** @param {number} at */
    function freed(at){
        const id = colors.get(at) ?? depths.get(at);
        if (id && id !== color && id !== z)
        {
            probe.releaseSurface(id);
        }
        colors.delete(at);
        depths.delete(at);
    }
    const stop = draw.watchPixels?.({ readBack, written, freed });
    function sweep(){
        for (const [owner, { id }] of buffers)
        {
            if (owner.refCount === 0)
            {
                probe.releaseBuffer(id);
                memory.release({ storages: [owner.base] }, id);
                buffers.delete(owner);
            }
        }
        for (const [id, item] of images)
        {
            if (item.owner.destroyed)
            {
                probe.releaseTexture(id);
                images.delete(id);
            }
        }
    }
    /** @param {any} _pipe @param {any} show */
    function install(_pipe, show){
        device.present = (/** @type {number} */ at)=>show(true, colors.get(at) ?? color);
        device.ReadBack = readBack;
        device.PixelsWritten = written;
        device.DepthFilled = (/** @type {any} */ surface, /** @type {any} */ rect, value = 0)=>{
            if (surface !== depthOf(target))
            {
                return;
            }
            const range = surface.pixelFormat.greenMask >>> 0 || 0xffff;
            const area = rect && [{ x1: rect.left, y1: rect.top,
                x2: rect.right, y2: rect.bottom }];
            /** @type {any} */
            const held = {};
            device.GetViewport(held);
            device.SetViewport({ X: 0, Y: 0, Width: target.width, Height: target.height });
            device.Clear(+!!area, area, 2, 0, ((value & range) >>> 0) / range, 0);
            device.SetViewport(held.viewport);
        };
        after(device, 'SetRenderTarget', (/** @type {any} */ surface)=>{
            target = surface;
            bind();
        });
        installDraws(device, probe, guest, refresh);
    }
    return { identify, refresh, readTexture, install, sweep, close(){
        on.devices.delete(storage);
        stop?.();
    } };
}

/** @param {any} device @param {any} probe @param {any} guest
 * @param {any} refresh */
function installDraws(device, probe, guest, refresh){
    const set = D3D7_COMMANDS;
    /** @param {string} name @param {number[]} a @param {any[]} refs
     * @param {any} [data] @param {number} [bytes] */
    function direct(name, a, refs, data, bytes = 0){
        const size = 8 + a.length * 4 + Math.ceil(bytes / 4) * 4;
        if (size > probe.input.byteLength)
        {
            return DDERR_INVALIDPARAMS;
        }
        refresh();
        const { input } = probe;
        const words = new Uint32Array(input.buffer, input.byteOffset, 2 + a.length);
        words[0] = set.commandSlot(name);
        words[1] = size;
        words.set(a, 2);
        if (bytes)
        {
            const offset = words.byteLength;
            if (typeof data === 'number')
            {
                guest.snapshot(data, bytes, input, offset);
            }
            else
            {
                putBytes(input, offset, data, 0, bytes);
            }
        }
        device.commands(input, refs, 0, size);
        return 0;
    }
    device.Clear = (/** @type {number} */ count, /** @type {any[]} */ rects,
        flags = 0, color = 0, z = 0, stencil = 0)=>
    {
        if (!(flags & 7))
        {
            return DDERR_INVALIDPARAMS;
        }
        count = rects ? Math.min(count, rects.length) : 0;
        const bits = new Uint32Array(Float32Array.of(z).buffer)[0];
        const a = [count, +!!rects, flags, color, bits, stencil];
        for (let i = 0; i < count; i++)
        {
            const r = rects[i];
            a.push(r.x1, r.y1, r.x2, r.y2);
        }
        return direct('Clear', a, []);
    };
    device.DrawPrimitiveVB = (type = 0, /** @type {any} */ vb, start = 0, n = 0)=>
        direct('DrawPrimitiveVB', [type, 1, start, n, 0], [vb]);
    device.DrawIndexedPrimitiveVB = (type = 0, /** @type {any} */ vb, start = 0, n = 0,
        /** @type {any} */ indices, count = 0)=>
        direct('DrawIndexedPrimitiveVB', [type, 1, start, n, 1, count, 0], [vb],
            indices, count * 2);
    /** @param {any[]} args */
    function draw(args){
        refresh();
        const [type, fvf, vertices, n, indices, count] = args;
        const stride = probe.legacyStride(fvf);
        const indexed = indices != null;
        if (!n || (indexed && !count))
        {
            return 0;
        }
        const offset = indexed ? 40 : 24;
        const start = offset + (indexed ? 4 * Math.ceil(count / 2) : 0);
        const bytes = n * stride;
        const input = probe.input;
        if (!stride || bytes <= 0 || bytes > input.byteLength - start
            || !(vertices?.length >= bytes) || (indexed && !(indices.length >= count * 2)))
        {
            return DDERR_INVALIDPARAMS;
        }
        const header = new Uint32Array(input.buffer, input.byteOffset, offset / 4);
        header[0] = 0x10004;
        header[1] = start + bytes;
        header[2] = type;
        header[3] = fvf;
        header[4] = n;
        header[5] = indexed ? count : 0;
        if (indexed)
        {
            putBytes(input, offset, indices, 0, count * 2);
        }
        putBytes(input, start, vertices, 0, bytes);
        device.commands(input, undefined, 0, start + bytes);
        return 0;
    }
    device.DrawPrimitive = device.DrawIndexedPrimitive = (/** @type {any[]} */ ...args)=>draw(args);
}

/** @param {any} gpu @param {string} format */
function writeOnly(gpu, format){
    const module = gpu.createShaderModule({ code: DEPTH_WRITE_SHADER });
    const layout = gpu.createBindGroupLayout({ entries: [
        { binding: 0, visibility: 2, buffer: { type: 'read-only-storage' } },
    ] });
    const shared = gpu.createPipelineLayout({ bindGroupLayouts: [layout] });
    const stencil = depthHasStencil(format);
    const bits = [];
    /** @param {number} bit */
    function write(bit){
        const face = { passOp: 'replace' };
        const target = bit < 0 ? { entryPoint: 'depthMain' }
            : { entryPoint: 'stencilMain', constants: { bit } };
        return gpu.createRenderPipeline({ layout: shared,
            vertex: { module, entryPoint: 'vertexMain' },
            fragment: { module, targets: [], ...target },
            depthStencil: { format, depthCompare: 'always', depthWriteEnabled: bit < 0,
                ...(bit < 0 ? {} : { stencilFront: face, stencilBack: face,
                    stencilWriteMask: 1 << bit }) } });
    }
    if (stencil)
    {
        for (let bit = 0; bit < 8; bit++)
        {
            bits.push(write(bit));
        }
    }
    return { stencil, write: { layout, depth: write(-1), bits } };
}
