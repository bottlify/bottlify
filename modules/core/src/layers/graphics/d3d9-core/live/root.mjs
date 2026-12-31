/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { materialOf, lightFromDwords } from '../../seam/structs.js';
import { D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DUSAGE,
    SIMULTANEOUS_TARGETS } from '../../d3d9/constants.js';
import { createDirect3D9 } from '../../d3d9/device.js';
import { playedDirect3D } from '../../remote/direct3d.js';
import { after, resources } from './resources.mjs';
import { storageReads } from './memory.mjs';
import { processOnCpu } from './process-vertices.mjs';
import { stateBlocks } from './state-blocks.mjs';
import { bindings } from './bindings.mjs';
import { constantLimit, individual, packets } from './packets.mjs';

/**
 * Retain the existing COM/guest-memory ABI. The JS device receives no GPU backend.
 *
 * @param {any} services @param {any} create @param {any} notify
 */
export function rustFactory(services, create, notify, replayed = false){
    const open = new Set();
    /** @param {any} options */
    function make(options){
        const { gpuDevice: gpu, backend, frames, guest, ...rest } = options;
        const root = createDirect3D9({ ...rest, guest, backend: undefined,
            createSampler: undefined, renderedElsewhere: true, extendedVertexFloats: true });
        after(root, 'CreateDevice',
            (/** @type {any} */ parameters, /** @type {any} */ created, flags = 0)=>{
                const { device } = created;
                const width = parameters.backBufferWidth;
                const height = parameters.backBufferHeight;
                const counts = { width, height, presents: 0, batches: 0, records: 0,
                    direct: 0, packetBytes: 0, comUpdates: 0 };
                const memory = storageReads(options);
                const probe = create(gpu, width, height, {
                    comBindings: true,
                    onScreen: options.onScreen,
                    blockRows: Boolean(options.handed),
                    vertexProcessing: flags & 0xa0,
                    deferShaderErrors: true,
                    recordedPackets: replayed,
                    undrawn: ()=>
                        rest.divergence?.('Direct3D', 'a draw was not made: no vertex or index'
                    + ' buffer bound, a range past the end of one, or a stride short of its'
                        + ' vertex'),
                    shaderRefused: (/** @type {any} */ failure)=>{
                        const stage = failure.pixel ? 'pixel' : 'vertex';
                        rest.divergence?.('Direct3D', stage + ' shader ' + failure.id
                        + ' was not drawn (compiler error ' + failure.code + ' at word '
                        + failure.word + ', opcode ' + failure.opcode + ')');
                        notify({ ...status(), refusedDraw: failure });
                    },
                    autoDepth: parameters.enableAutoDepthStencil === true,
                    autoDepthFormat: parameters.enableAutoDepthStencil
                        ? parameters.autoDepthStencilFormat : undefined,
                    batchSubmits: true,
                    storeCount: options.storeCount,
                    occlusionCounted: options.occlusionCounted,
                    readBuffer: memory.readBuffer,
                    readTexture: (/** @type {number} */ id, /** @type {number} */ level,
                    /** @type {number} */ face, /** @type {number} */ x, /** @type {number} */ y,
                        /** @type {number} */ w, /** @type {number} */ h)=>
                        store.readTexture(id, level, face, x, y, w, h, true),
                });
                device.countedBy = probe;
                const store =
                    resources(device, guest, probe, memory, backend, parameters, replayed,
                        options);
                const pipe = packets(probe, store.identify);
                // Recording writes the CPU result synchronously. Its WAIT.NONE
                // record includes all and only the changed destination ranges.
                device.ProcessVertices = replayed
                    ? (/** @type {any} */ _start, /** @type {any} */ _index,
                        /** @type {any} */ count,
                        /** @type {any} */ destination)=>
                    {
                        if (!count)
                        {
                            return 0;
                        }
                        return memory.processed(probe, destination) ? 0 : D3DERR_INVALIDCALL;
                    }
                    : processOnCpu(device, guest, probe, store.identify);
                // The recording device asks the worker for these pixels. The
                // COM device has no renderer and would copy stale guest bytes.
                device.GetRenderTargetData =
                function(/** @type {any} */ target, /** @type {any} */ into){
                    const /** @type {any} */ from = {}, /** @type {any} */ to = {};
                    if (!target || !into || target.GetDesc(from) || into.GetDesc(to)
                    || !(from.desc.Usage & D3DUSAGE.RENDERTARGET)
                    || to.desc.Pool !== D3DPOOL.SYSTEMMEM
                    || from.desc.Format !== to.desc.Format
                    || from.desc.Width !== to.desc.Width || from.desc.Height !== to.desc.Height)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const { Width, Height } = from.desc;
                    // cold: a whole picture read back, for which the program waits.
                    return probe.readTarget(store.identify(target), backend, Width, Height, null,
                        (/** @type {Uint8Array} */ pixels)=>
                            probe.writeTarget(pixels, guest, into.base, to.desc)).then(()=>0);
                };
                const status = ()=>({ ...counts, ...probe.stats });
                let screens = new WeakMap();
                /**
             * The displayed surface can differ from both render target zero
             * and the current back buffer after a flip. An additional chain
             * remembers its own presentation, even into a hidden window.
             *
             * @param {any} into @param {any} chain
             */
                function readFront(into, chain){
                /** @type {any} */
                    const out = {};
                    if (!into || into.GetDesc(out) || out.desc.Format !== D3DFMT.A8R8G8B8
                    || out.desc.Pool !== D3DPOOL.SYSTEMMEM)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const texture = probe.frontTexture(chain);
                    const { Width, Height } = out.desc;
                    /** @param {any} image */
                    const copy = image=>{
                        probe.writeFront(image, guest, into.base, Width, Height);
                        store.written(into);
                        return 0;
                    };
                    if (!texture)
                    {
                        return Promise.resolve(null).then(copy);
                    }
                    const frame = backend.beginFrame({ cut: null });
                    const readBack = frame.snapshot({ texture, width: texture.width,
                        height: texture.height, format: texture.format });
                    frame.end();
                    return readBack().then(copy);
                }
                device.GetFrontBufferData =
                (/** @type {number} */ index, /** @type {any} */ into)=>index === 0
                    ? readFront(into, null) : D3DERR_INVALIDCALL;
                let closed = false;
                const close = ()=>{
                    if (!closed)
                    {
                        closed = true;
                        open.delete(close);
                        store.close();
                        probe.destroy();
                    }
                };
                open.add(close);
                const release = device.release;
                device.release = function(){
                    const n = release.call(this);
                    if (this.destroyed)
                    {
                        close();
                    }
                    return n;
                };
                /**
             * @param {number} table @param {number} index @param {any} state @param {any} result
             */
                function read(table, index, state, result){
                    const value = probe.numericState(table, index, state);
                    if (value >= 0)
                    {
                        result.value = value;
                    }
                    return value === -1 ? D3DERR_INVALIDCALL : 0;
                }
                device.ValidateDevice = (/** @type {any} */ out)=>{
                    const hr = probe.validateDevice() >>> 0;
                    if (!hr)
                    {
                        out.passes = 1;
                    }
                    return hr;
                };
                device.GetRenderState =
                (/** @type {number} */ id, /** @type {any} */ result)=>read(0, 0, id, result);
                device.GetSamplerState =
                (/** @type {any} */ i, /** @type {number} */ id, /** @type {any} */ result)=>
                    read(1, i, id, result);
                device.GetTextureStageState =
                (/** @type {any} */ i, /** @type {number} */ id, /** @type {any} */ result)=>
                    read(2, i, id, result);
                device.GetStreamSourceFreq = (/** @type {any} */ i, /** @type {any} */ out)=>{
                    const value = probe.numericState(3, i, 0);
                    if (value < 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    out.frequency = value;
                    return 0;
                };
                /** @param {any} i */
                const rectWord = i=>probe.numericState(5, 0, i);
                device.GetScissorRect = (/** @type {any} */ out)=>{
                    out.rect = { left: rectWord(0), top: rectWord(1),
                        right: rectWord(2), bottom: rectWord(3) };
                    return 0;
                };
                /** @param {any} i */
                const view = i=>probe.numericState(4, 0, i);
                device.GetViewport = (/** @type {any} */ out)=>{
                    out.depthWords = [view(4), view(5)];
                    const f = new Float32Array(Uint32Array.from(out.depthWords).buffer);
                    out.viewport = { X: view(0), Y: view(1), Width: view(2), Height: view(3),
                        MinZ: f[0], MaxZ: f[1] };
                    return 0;
                };
                device.GetTransform = (/** @type {number} */ id, /** @type {any} */ out)=>{
                    out.matrix = new Float32Array(probe.fixedWords(0, id).buffer);
                    return 0;
                };
                device.GetClipPlane = (/** @type {number} */ id, /** @type {any} */ out)=>{
                    out.plane = new Float32Array(probe.fixedWords(1, id).buffer);
                    return 0;
                };
                device.GetMaterial = (/** @type {any} */ out)=>{
                    out.material = materialOf(new Float32Array(probe.fixedWords(2).buffer));
                    return 0;
                };
                device.GetLight = (/** @type {number} */ id, /** @type {any} */ out)=>{
                    const data = probe.fixedWords(3, id);
                    if (!data)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    out.light = lightFromDwords(new Float32Array(data.buffer), data);
                    return 0;
                };
                device.GetLightEnable = (/** @type {number} */ id, /** @type {any} */ out)=>{
                    const data = probe.fixedWords(3, id);
                    if (!data)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    out.enabled = data[26];
                    return 0;
                };
                const apply = bindings(device);
                device.commands =
                function(/** @type {any} */ bytes, /** @type {any} */ refs, from = 0,
                    to = bytes.byteLength)
                {
                    try
                    {
                        const n = pipe.send(bytes, refs, from, to);
                        counts.batches++;
                        counts.records += n;
                        counts.packetBytes += to-from;
                        const updates = probe.syncBindings(apply, refs);
                        counts.comUpdates += updates;
                        services.audit?.(n, to-from, false, updates);
                        return n;
                    }
                    catch (e){
                        notify({ ...status(), error: String(e), from, to });
                        throw e;
                    }
                };
                const installBlocks = stateBlocks(device, probe, pipe, individual);
                for (const name of individual)
                {
                    const limit = name === 'SetVertexShaderConstantF' && (flags & 0xa0)
                        ? 2048 : constantLimit(name);
                    if (limit)
                    {
                        const pixel = name.startsWith('SetPixel');
                        const kind = name.at(-1);
                        device['Get' + name.slice(3)] =
                        (/** @type {number} */ start, /** @type {number} */ count,
                            /** @type {any} */ out)=>
                        {
                            if ((start >>> 0) + (count >>> 0) > limit)
                            {
                                return D3DERR_INVALIDCALL;
                            }
                            out.values = probe.constantValues(pixel, kind, start, count);
                            return 0;
                        };
                    }
                    device[name] = function(/** @type {any[]} */ ...args){
                        if (limit && (!args[1] || (args[0] >>> 0) + (args[2] >>> 0) > limit))
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        // A direct COM call can probe invalid targets. Return the HRESULT
                        // before passing a rejected handle to the command processor.
                        if (name === 'SetRenderTarget' || name === 'SetDepthStencilSurface')
                        {
                            const color = name === 'SetRenderTarget';
                            const target = args[color ? 1 : 0];
                            if (color && ((args[0] >>> 0) >= SIMULTANEOUS_TARGETS
                            || (args[0] === 0 && !target)))
                            {
                                return D3DERR_INVALIDCALL;
                            }
                            if (target)
                            {
                            /** @type {any} */
                                const info = {};
                                target.GetDesc(info);
                                const usage = color ? D3DUSAGE.RENDERTARGET : D3DUSAGE.DEPTHSTENCIL;
                                if (!(info.desc.Usage & usage))
                                {
                                    return D3DERR_INVALIDCALL;
                                }
                            }
                        }
                        // An invalid direct scene call leaves the current scene untouched.
                        if ((name === 'BeginScene' && device.inScene)
                        || (name === 'EndScene' && !device.inScene))
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        if ((name === 'SetRenderState' && probe.numericState(0, 0, args[0]) === -1)
                        || (name === 'SetSamplerState'
                            && probe.numericState(1, args[0], args[1]) === -1)
                        || (name === 'SetTextureStageState'
                            && probe.numericState(2, args[0], args[1]) === -1))
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        if ((name === 'SetViewport' && (!args[0] || !(args[0].Width > 0)
                        || !(args[0].Height > 0) || args[0].X < 0 || args[0].Y < 0))
                        || (name === 'SetScissorRect' && !args[0])
                        || ((name === 'SetTransform' || name === 'MultiplyTransform')
                            && args[1]?.length !== 16)
                        || (name === 'SetClipPlane' && args[1]?.length !== 4)
                        || (name === 'SetLight' && !args[1])
                        || (name === 'SetMaterial' && !args[0])
                        || (name === 'SetFVF' && (args[0] >>> 8 & 15) > 8))
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        const count = pipe.single(name, args);
                        if (count === -1)
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        if (count !== 1 && count !== -5)
                        {
                            throw new Error('Expected one D3D9 command for ' + name);
                        }
                        const updates = probe.syncBindings(apply, pipe.objects);
                        counts.comUpdates += updates;
                        services.audit?.(1, 0, true, updates);
                        counts.direct++;
                        return count === -5 ? D3DERR_INVALIDCALL : 0;
                    };
                }
                // This switch is device state, outside D3D state blocks.
                if (flags & 0xa0)
                {
                    device.GetSoftwareVertexProcessing = ()=>probe.softwareProcessing();
                    device.SetSoftwareVertexProcessing = (/** @type {any} */ value)=>{
                        const enabled = value === true;
                        if (!(flags & 0x80))
                        {
                            return enabled === !!(flags & 0x20) ? 0 : D3DERR_INVALIDCALL;
                        }
                        pipe.single('SetSoftwareVertexProcessing', [+enabled]);
                        return 0;
                    };
                }
                installBlocks();
                /**
             * What the program drew goes in the submit of the frame that shows it.
             *
             * @param {number} id @param {any} owner
             */
                const show = (id, owner)=>{
                    const ticket = frames?.recorded();
                    const frame = backend.beginFrame();
                    try
                    {
                        const texture = probe.flush(id, frame.ahead);
                        probe.rememberFront(owner, true, texture);
                        counts.width = texture.width;
                        counts.height = texture.height;
                        let screen = screens.get(texture);
                        if (!screen)
                        {
                            screen = backend.surfaceOver(texture, { label: 'D3D9 Rust',
                                width: texture.width, height: texture.height,
                                format: texture.format });
                            screens.set(texture, screen);
                        }
                        frame.present(screen);
                    }
                    finally
                    {
                        frame.end();
                        probe.settled();
                    }
                    frames?.submitted(ticket);
                };
                /**
             * The implicit chain already calls device.Present. Additional
             * chains own independent back buffers and can present while a
             * different render target is bound.
             *
             * @param {number} result @param {boolean} shown @param {any} buffer
             */
                const display = (result, shown, buffer, owner = null)=>{
                    if (result !== 0)
                    {
                        return result;
                    }
                    const id = buffer ? store.identify(buffer) : 0;
                    if (shown)
                    {
                        show(id, owner);
                    }
                    else
                    {
                        probe.rememberFront(owner, shown, probe.flush(id));
                    }
                    if (!buffer)
                    {
                        store.rotate();
                    }
                    counts.presents++;
                    if (counts.presents === 1 || counts.presents%60 === 0 || services.reportAll)
                    {
                        notify(status());
                    }
                    store.sweep();
                    const wait = frames?.held();
                    return wait ? wait.then(()=>result) : result;
                };
                const present = device.Present;
                device.Present = function(shown = true){
                    return display(present.call(this, shown), shown, null);
                };
                after(device, 'CreateAdditionalSwapChain',
                    (/** @type {any} */ _parameters, /** @type {any} */ out)=>{
                        const chain = out.swapChain;
                        chain.GetFrontBufferData =
                            (/** @type {any} */ into)=>readFront(into, chain);
                        const presented = chain.Present;
                        chain.Present = function(shown = true){
                            const buffer = this.backBuffers[0];
                            return display(presented.call(this, shown), shown, buffer, this);
                        };
                        const freed = chain.release;
                        chain.release = function(){
                            const left = freed.call(this);
                            if (this.destroyed)
                            {
                                probe.forgetFront(this);
                            }
                            return left;
                        };
                    });
                after(device, 'Reset', (/** @type {any} */ p)=>{
                    store.reset(p.backBufferWidth, p.backBufferHeight,
                        p.enableAutoDepthStencil === true,
                        p.enableAutoDepthStencil ? p.autoDepthStencilFormat : undefined, p);
                    counts.width = p.backBufferWidth;
                    counts.height = p.backBufferHeight;
                    screens = new WeakMap();
                });
                device.idle = ()=>{
                    probe.flush();
                    return gpu.queue.onSubmittedWorkDone();
                };
                device.diagnostics = ()=>({ rustD3D9: status() });
            });
        return root;
    }
    return { make, closeAll(){
        for (const close of open)
        {
            close();
        }
    } };
}

/** @param {any} services @param {any} create @param {any} notify */
export function playRust(services, create, notify){
    const { make, closeAll } = rustFactory(services, create, notify, true);
    const played = playedDirect3D(make, services);
    played.root.close = closeAll;
    return played;
}
