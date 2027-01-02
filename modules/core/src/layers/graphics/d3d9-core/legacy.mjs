/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { stampOf } from '../internal/command-table.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { DDERR_INVALIDPARAMS, transformStateOf } from '../d3d7/constants.js';
import { materialOf, lightFromDwords } from '../seam/structs.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { D3DERR_INVALIDCALL } from '../d3d9/constants.js';
import { legacyBlocks } from './live/legacy-blocks.mjs';
import { bindings } from './live/bindings.mjs';
import { packets, individual } from './live/packets.mjs';
import { after, declaration, endsWithRoot, resources } from './live/resources.mjs';
import { storageReads } from './live/memory.mjs';

/** @type {readonly never[]} */
const empty = Object.freeze([]);

/** @param {any} services @param {any} create */
export function eightRoot(services, create){
    // The COM object keeps the program's handles, never a second GPU backend.
    /** @type {any} */
    const root = createDirect3D8({ ...services, backend: undefined,
        createSampler: undefined, renderedElsewhere: true });
    const open = new Set();
    after(root, 'CreateDevice', (/** @type {any} */ p, /** @type {any} */ out)=>{
        attach({ ...services, open }, create, out.device, p);
    });
    root.close = ()=>open.forEach(close=>close());
    return root;
}

/** @param {any} services @param {any} create @param {any} device @param {any} p
 * @param {any} [seven] */
export function attach(services, create, device, p, seven){
    const api = seven ? 7 : 8;
    const set = seven ? D3D7_COMMANDS : D3D8_COMMANDS;
    const { gpuDevice: gpu, guest, backend, frames } = services;
    const memory = storageReads(services);
    const probe = create(gpu, p.backBufferWidth || 640, p.backBufferHeight || 480, {
        comBindings: true,
        onScreen: services.onScreen,
        compressedTextures: services.compressedTextures,
        deferShaderErrors: true,
        blockRows: Boolean(services.handed),
        recordedPackets: true,
        readDepth: !!seven,
        autoDepth: Boolean(p.enableAutoDepthStencil),
        autoDepthFormat: p.autoDepthStencilFormat,
        storeCount: services.storeCount,
        readBuffer: memory.readBuffer,
        readTexture: (/** @type {number} */ id, /** @type {number} */ level, face = 0,
            x = 0, y = 0, w = 0, h = 0)=>store.readTexture(id, level, face, x, y, w, h, true),
        undrawn: ()=>services.divergence?.('Direct3D ' + api, 'Rust skipped a draw', 'loss'),
        shaderRefused: (/** @type {any} */ why)=>
            services.divergence?.('Direct3D ' + api, 'Shader refused ' + why.id, 'loss'),
    });
    if (probe.legacyStamp(api) !== parseInt(stampOf(set).split(':')[1], 16))
    {
        probe.destroy();
        throw new Error('Legacy renderer command table mismatch');
    }
    device.countedBy = probe;
    const store = seven ? seven(probe, memory)
        : resources(device, guest, probe, memory, backend, p, true, services, true);
    const pipe = packets(probe, store.identify, { api, set });
    const apply = bindings(device, api, store.resolve);
    const finishBlocks = legacyBlocks(device, probe, store.identify, set);
    const counts = { records: 0, batches: 0, direct: 0, comUpdates: 0, presents: 0 };
    const status = ()=>({ ...counts, ...probe.stats });
    device.diagnostics = ()=>({ frames: counts.presents, ['rustD3D' + api]: status() });
    device.commands = (/** @type {any} */ bytes, /** @type {readonly any[]} */ refs = empty,
        from = 0, to = bytes.byteLength)=>
    {
        if (from === to && !refs.length)
        {
            return 0;
        }
        store.refresh?.();
        const n = pipe.send(bytes, refs, from, to);
        const updates = probe.syncBindings(apply, refs);
        counts.batches++;
        counts.records += n;
        counts.comUpdates += updates;
        services.audit?.(n, to - from, false, updates);
        return n;
    };
    // Individual COM calls enter the same instance and retain the state of
    // earlier packets, including base vertex, textures and transform matrices.
    for (const name of individual)
    {
        if (!device[name] || (!set.COMMANDS[name] && name !== 'MultiplyTransform'))
        {
            continue;
        }
        if (seven && (name === 'DrawPrimitive' || name === 'DrawIndexedPrimitive'))
        {
            continue;
        }
        device[name] = function(/** @type {any[]} */ ...args){
            if ((name === 'BeginScene' && device.inScene)
                || (name === 'EndScene' && !device.inScene))
            {
                return D3DERR_INVALIDCALL;
            }
            if ((name === 'SetTransform' || name === 'MultiplyTransform')
                && (args[1]?.length !== 16 || (seven && transformStateOf(args[0]) === null)))
            {
                return invalid;
            }
            if (seven && name === 'MultiplyTransform')
            {
                args[0] = transformStateOf(args[0]);
            }
            if ((!seven && name === 'SetVertexShader' && (args[0] & 1)
                && !device.vertexShaders.has(args[0]))
                || (!seven && name === 'SetPixelShader' && args[0]
                    && !device.pixelShaders.has(args[0])))
            {
                return invalid;
            }
            store.refresh?.();
            const count = pipe.single(name, args);
            if (count < 0)
            {
                return D3DERR_INVALIDCALL;
            }
            counts.comUpdates += probe.syncBindings(apply, pipe.objects);
            counts.direct++;
            return 0;
        };
    }
    const invalid = seven ? DDERR_INVALIDPARAMS : D3DERR_INVALIDCALL;
    const original = device.GetRenderState;
    device.GetRenderState = (/** @type {number} */ id, /** @type {any} */ out)=>{
        const hr = original.call(device, id, out);
        const value = probe.numericState(6, 0, id);
        if (!hr && value >= 0)
        {
            out.value = value;
        }
        return hr;
    };
    const getStage = device.GetTextureStageState;
    device.GetTextureStageState = (stage = 0, id = 0, /** @type {any} */ out)=>{
        const hr = getStage.call(device, stage, id, out);
        const value = probe.numericState(api, stage, id);
        if (!hr && value >= 0)
        {
            out.value = value;
        }
        return hr;
    };
    device.GetTransform = (id = 0, /** @type {any} */ out)=>{
        const key = seven ? transformStateOf(id) : id;
        if (key == null)
        {
            return invalid;
        }
        out.matrix = new Float32Array(probe.fixedWords(0, key).buffer);
        return 0;
    };
    device.GetClipPlane = (id = 0, /** @type {any} */ out)=>{
        if (id < 0 || id >= 6)
        {
            return invalid;
        }
        out.plane = new Float32Array(probe.fixedWords(1, id).buffer);
        return 0;
    };
    device.GetMaterial = (/** @type {any} */ out)=>{
        out.material = materialOf(new Float32Array(probe.fixedWords(2).buffer));
        return 0;
    };
    device.GetLight = (id = 0, /** @type {any} */ out)=>{
        const data = probe.fixedWords(3, id);
        if (!data)
        {
            return invalid;
        }
        out.light = lightFromDwords(new Float32Array(data.buffer), data);
        return 0;
    };
    device.GetLightEnable = (id = 0, /** @type {any} */ out)=>{
        const data = probe.fixedWords(3, id);
        if (!data)
        {
            return invalid;
        }
        out.enabled = seven ? Boolean(data[26]) : data[26];
        return 0;
    };
    device.GetViewport = (/** @type {any} */ out)=>{
        const view = (i = 0)=>probe.numericState(4, 0, i);
        const z = new Float32Array(Uint32Array.of(view(4), view(5)).buffer);
        out.viewport = { X: view(), Y: view(1), Width: view(2), Height: view(3),
            MinZ: z[0], MaxZ: z[1] };
        if (!seven)
        {
            out.depthWords = [view(4), view(5)];
        }
        return 0;
    };
    const screens = new WeakMap();
    /** @param {boolean} shown @param {number} [id] */
    function show(shown, id = 0){
        if (shown)
        {
            const ticket = frames?.recorded();
            const frame = backend.beginFrame();
            try
            {
                const texture = probe.flush(id, frame.ahead);
                let screen = screens.get(texture);
                if (!screen)
                {
                    screen = backend.surfaceOver(texture, { label: 'Direct3D ' + api,
                        width: texture.width, height: texture.height, format: texture.format });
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
        }
        else
        {
            const ticket = frames?.recorded();
            probe.flush(id);
            frames?.submitted(ticket);
        }
        counts.presents++;
        store.sweep();
        const wait = frames?.held();
        return wait ? wait.then(()=>0) : 0;
    }
    if (seven)
    {
        store.install(pipe, show);
    }
    else
    {
        shaders(device, probe, pipe);
        const present = device.Present;
        device.Present = (shown = true)=>{
            const hr = present.call(device, shown);
            if (hr)
            {
                return hr;
            }
            const result = show(shown);
            store.rotate();
            return result;
        };
        after(device, 'Reset', (/** @type {any} */ settings)=>{
            store.reset(settings.backBufferWidth, settings.backBufferHeight,
                settings.enableAutoDepthStencil === true, settings.autoDepthStencilFormat,
                settings);
        });
    }
    finishBlocks();
    device.idle = ()=>{
        probe.flush();
        return backend.workDone();
    };
    endsWithRoot(device, services.open, left=>(seven ? left === 0 : device.destroyed), ()=>{
        store.close();
        probe.destroy();
    });
}

/** @param {any} device @param {any} probe @param {any} pipe */
function shaders(device, probe, pipe){
    const { vertexShaders, pixelShaders } = device;
    after(device, 'CreateVertexShader', (/** @type {any[]} */ ...args)=>{
        const id = args[2].handle;
        const { declaration: layout, tokens } = vertexShaders.get(id);
        probe.createVertexDeclaration(id, declaration(layout.elements));
        if (tokens)
        {
            probe.createVertexShader(id, tokens);
        }
        if (layout.constants.length)
        {
            const data = [];
            for (const { register, values } of layout.constants)
            {
                data.push(register, 0, values.length / 4,
                    ...new Uint32Array(values.buffer, values.byteOffset, values.length));
            }
            probe.saveLegacy(1, id, data);
        }
    });
    after(device, 'CreatePixelShader', (/** @type {any} */ _, /** @type {any} */ out)=>{
        probe.createPixelShader(out.handle, pixelShaders.get(out.handle).tokens);
    });
    for (const pixel of [false, true])
    {
        const name = pixel ? 'PixelShader' : 'VertexShader';
        const handles = pixel ? pixelShaders : vertexShaders;
        const drop = device['Delete' + name];
        const limit = pixel ? 8 : 96;
        device['Delete' + name] = (id = 0)=>{
            const shader = handles.get(id);
            const hr = drop.call(device, id);
            if (hr)
            {
                return hr;
            }
            if ((pixel ? probe.boundShader(true) : probe.boundDeclaration()) === id)
            {
                device['Set' + name](0);
            }
            if (!pixel)
            {
                probe.releaseVertexDeclaration(id);
                probe.saveLegacy(1, id, []);
            }
            if (shader.tokens)
            {
                probe['release' + name](id);
            }
            return 0;
        };
        device['Set' + name + 'Constant'] = (start = 0, /** @type {any} */ values, n = 0)=>{
            if (start < 0 || n < 0 || start + n > limit || !(values?.length >= 4 * n))
            {
                return D3DERR_INVALIDCALL;
            }
            const data = values instanceof Float32Array ? values : Float32Array.from(values);
            return !n || pipe.single('Set' + name + 'ConstantF', [start, data, n]) === 1
                ? 0 : D3DERR_INVALIDCALL;
        };
        device['Get' + name + 'Constant'] = (start = 0, n = 0, /** @type {any} */ out)=>{
            if (start < 0 || n < 0 || start + n > limit)
            {
                return D3DERR_INVALIDCALL;
            }
            out.values = probe.constantValues(pixel, 'F', start, n);
            return 0;
        };
    }
}
