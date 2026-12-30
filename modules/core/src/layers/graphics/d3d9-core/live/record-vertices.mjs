/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { putLight, putMaterial } from '../../seam/structs.js';
import { IDENTITY } from '../../d3d8/matrix.js';
import { D3DERR_INVALIDCALL, D3DRS } from '../../d3d9/constants.js';
import { processOnCpu } from './process-vertices.mjs';

/** @param {any} source */
function create(source){
    const module = source instanceof WebAssembly.Module ? source : new WebAssembly.Module(source);
    const { exports: core } = /** @type {any} */ (new WebAssembly.Instance(module));
    const memory = core.memory.buffer;
    const input = new Uint8Array(memory, core.input(), core.capacity());
    const render = new Uint32Array(memory, core.render(), core.states());
    const fixed = new Uint32Array(memory, core.fixed(), 119+512*27);
    const floats = new Float32Array(memory, core.fixed(), fixed.length);
    return { core, render, fixed, floats, probe: {
        input, processVertices: core.process_vertices,
        boundShader: ()=>0, // Already checked by the COM call.
        numericState: (/** @type {any} */ _table, /** @type {any} */ _slot, /** @type {number} */ id)=>render[id],
    } };
}

/**
 * Provide d3d9-record.wasm as preloaded bytes or a precompiled module.
 * No fetch, compilation or scratch allocation at device creation. Pass
 * the wrapped factory to recordedDirect3D. Direct devices are unchanged.
 *
 * @param {any} factory @param {WebAssembly.Module} source
 */
export function withRecordedVertices(factory, source){
    let shared;
    return (/** @type {any} */ options={})=>{
        if (!options.drawsFrom || !options.renderedElsewhere)
        {
            return factory(options);
        }
        return factory({ ...options, extendedVertexFloats: true, processRecorded(/** @type {any} */ device, /** @type {any} */ guest, /** @type {any} */ model, /** @type {any[]} */ ...args){
            return run(shared ??= create(source), device, guest, model, ...args);
        } });
    };
}

/**
 * No COM object or guest memory is retained between calls.
 *
 * @param {any} scratch @param {any} device @param {any} guest @param {any} model
 * @param {...any} args
 */
function run(scratch, device, guest, model, ...args){
    const { core, render, fixed, floats, probe } = scratch;
    const { x, y, width, height, minDepth, maxDepth } = model.viewport.rect;
    fixed.set([x, y, width, height]);
    floats.set([minDepth, maxDepth], 4);
    putMaterial(floats.subarray(6, 23), model.material);
    for (let i=0; i<render.length; i++) render[i] = model.renderStates.get(i) ?? 0;
    for (let i=0; i<6; i++)
    {
        const transform = i<2 ? 2+i : 254+i;
        floats.set(model.transforms.get(transform) ?? IDENTITY, 23+16*i);
    }
    const lights = render[D3DRS.LIGHTING]
        ? [...model.lights.entries()].filter(([, r])=>r.enabled).sort(([a], [b])=>a-b)
        : [];
    if (lights.length>512)
    {
        return D3DERR_INVALIDCALL;
    }
    for (let i=0; i<lights.length; i++)
    {
        const at = 119+i*27;
        putLight(floats.subarray(at, at+26), fixed.subarray(at, at+26), lights[i][1].light);
        fixed[at+26] = 128;
    }
    if (core.prepare(lights.length))
    {
        return D3DERR_INVALIDCALL;
    }
    /** @type {(...rest: any[]) => number} */
    const process = processOnCpu(device, guest, probe, null);
    return process(...args);
}
