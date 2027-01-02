/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';
import { compiledAt } from '../remote/rust-module.js';
import { D3DRS } from '../d3d8/constants.js';
import { D3D_OK, DDERR_INVALIDPARAMS } from '../d3d7/constants.js';
import { DDERR_OUTOFMEMORY } from '../ddraw/constants.js';

const FILE = /** @type {{ BOTTLIFY_D3D7_CPU?: string }} */ (import.meta).BOTTLIFY_D3D7_CPU
    ?? './processor.wasm';

export async function processor(){
    return makeProcessor(await compiledAt(new URL(FILE, import.meta.url)));
}

/**
 * The program's memory is there for the call that reads it alone: compiled code of a past run keeps
 * the instance (`internal/relayed.js`), and would keep that memory with it.
 *
 * @param {WebAssembly.Module} module
 */
export function makeProcessor(module){
    /** @type {any} */
    let guest = null;
    const ids = [D3DRS.DIFFUSEMATERIALSOURCE, D3DRS.AMBIENTMATERIALSOURCE,
        D3DRS.SPECULARMATERIALSOURCE, D3DRS.EMISSIVEMATERIALSOURCE];
    const names = ['Diffuse', 'Ambient', 'Specular', 'Emissive'];
    let start = 0;
    /** @type {any} */
    let execute = null;
    /** @type {any} */
    let output = null;
    /** @type {any} */
    let fog = null;
    let base = 0, stride = 0;
    const addresses = new Float64Array(13);
    const steps = new Float64Array(13);
    /** @type {any} */
    const core = new WebAssembly.Instance(module, { guest: {
        sqrt: Math.sqrt,
        power: Math.pow,
        /** @param {number} offset */
        instruction: offset=>guest.u32(start + (offset >>> 0)),
        status: ()=>execute.status(),
        /** @param {number} op @param {number} size @param {number} count @param {number} at */
        issue: (op, size, count, at)=>execute.issue(op, size, count, at >>> 0),
        /** @param {number} x @param {number} y @param {number} z */
        fog: (x, y, z)=>fog(x, y, z),
        /** @param {number} id @param {number} k @param {number} at */
        read: (id, k, at)=>guest.u32(addresses[id] + steps[id] * k + at),
        /** @param {number} k @param {number} at @param {number} bits */
        write: (k, at, bits)=>output.set32(base + stride * k + at, bits >>> 0),
    } }).exports;
    let a = new Float64Array(core.memory.buffer, core.parameters(), 1280);
    /** @param {number} at @param {any} c */
    function rgb(at, c){
        a[at] = c.r;
        a[at + 1] = c.g;
        a[at + 2] = c.b;
    }

    /** @param {any} params */
    function process(params){
        const { request, count, destIndex, worldViews, normalMatrices, weights, projection, vp,
            depthRange, lighting, lights, normalize, localViewer, specularOn, colorVertex,
            sceneAmbient, vertexFog, fogOf, destDiffuse, destSpecular, destNormal, copying,
            from, to } = params;
        const { state, source, dest, memory } = request;
        if (count === 0)
        {
            return D3D_OK;
        }
        stride = to.stride;
        base = dest.base + destIndex * stride;
        const trailing = !to.preTransformed && destIndex + count < dest.numVertices;
        const end = base + count * stride + (trailing ? 4 : 0);
        if (base < 0 || !Number.isSafeInteger(end) || end > 0x100000000
            || lights.length > 32 || (copying && to.texCoordSets > 8))
        {
            return DDERR_INVALIDPARAMS;
        }
        if (a.buffer !== core.memory.buffer)
        {
            a = new Float64Array(core.memory.buffer, core.parameters(), 1280);
        }
        let alias = false;
        let invalid = false;
        /** @param {number} id @param {string} name @param {number} width */
        function input(id, name, width, skip = 0){
            const address = source.addressOf(name, 0);
            if (address === null)
            {
                return false;
            }
            const step = count > 1 ? source.addressOf(name, 1) - address : 0;
            const first = address + skip;
            const last = first + (count - 1) * step + width;
            if (first < 0 || step < 0 || !Number.isSafeInteger(last) || last > 0x100000000)
            {
                invalid = true;
                return false;
            }
            verifyGuestRange(memory.from, first, last - first);
            addresses[id] = first;
            steps[id] = step;
            alias ||= memory.into === memory.from && first < end && base < last;
            return true;
        }
        if (!input(0, 'position', 12))
        {
            return DDERR_INVALIDPARAMS;
        }
        for (let i = 0; i <= weights; i++)
        {
            a.set(worldViews[i], i * 16);
            const inverse = normalMatrices[i];
            a[220 + i] = Number(!!inverse);
            if (inverse)
            {
                a.set(inverse, 64 + i * 16);
            }
        }
        a.set(projection, 128);
        const blend = weights && (from.blendWeights
            ? input(1, 'blendWeight', weights * 4) : input(1, 'position', weights * 4, 12));
        const normals = (lighting || (copying && destNormal)) && input(4, 'normal', 12);
        const diffuse = (lighting || (copying && destDiffuse)) && input(2, 'diffuse', 4);
        const specular = (lighting || (copying && destSpecular)) && input(3, 'specular', 4);
        a[144] = weights;
        a[145] = +blend;
        a[146] = vp.x;
        a[147] = vp.y;
        a[148] = vp.width;
        a[149] = vp.height;
        a[150] = vp.minDepth;
        a[151] = depthRange;
        a[152] = +lighting;
        a[153] = +!!diffuse;
        a[154] = +!!specular;
        a[155] = +!!normals;
        a[156] = +normalize;
        a[157] = +localViewer;
        a[158] = lights.length;
        a[159] = +specularOn;
        if (lighting)
        {
            a[160] = state.material.Power;
            for (let i = 0; i < 4; i++)
            {
                a[161 + i] = colorVertex ? (state.renderStates.get(ids[i]) ?? 0) : 0;
                const c = state.material[names[i]];
                rgb(168 + i * 4, c);
                a[171 + i * 4] = c.a;
            }
            rgb(165, sceneAmbient);
            a[184] = +vertexFog;
            for (let i = 0; i < lights.length; i++)
            {
                const l = lights[i];
                const at = 256 + 32 * i;
                a[at] = l.Type;
                a.set(l.cameraPosition, at + 1);
                a.set(l.cameraDirection, at + 4);
                a[at + 7] = l.Range;
                a[at + 8] = +(l.Legacy === true);
                a[at + 9] = l.Attenuation0;
                a[at + 10] = l.Attenuation1;
                a[at + 11] = l.Attenuation2;
                a[at + 12] = Math.cos(l.Theta / 2);
                a[at + 13] = Math.cos(l.Phi / 2);
                a[at + 14] = l.Falloff;
                rgb(at + 15, l.Ambient);
                rgb(at + 18, l.Diffuse);
                rgb(at + 21, l.Specular);
            }
        }
        let fields = 0;
        if (copying && normals && destNormal)
        {
            a[186] = 4;
            a[187] = destNormal.offset;
            a[188] = 3;
            fields++;
        }
        for (let i = 0; i < (copying ? to.texCoordSets : 0); i++)
        {
            const name = 'texCoord' + i;
            const origin = params.has(from, name);
            const target = params.has(to, name);
            if (origin && target)
            {
                const n = Math.min(params.floatsOf(origin.format), params.floatsOf(target.format));
                if (input(5 + i, name, 4 * n))
                {
                    const at = 186 + fields++ * 3;
                    a[at] = 5 + i;
                    a[at + 1] = target.offset;
                    a[at + 2] = n;
                }
            }
        }
        if (invalid)
        {
            return DDERR_INVALIDPARAMS;
        }
        a[185] = fields;
        a[213] = to.preTransformed ? 4 : 3;
        a[214] = (lighting || copying) && destDiffuse ? destDiffuse.offset : -1;
        a[215] = (lighting || copying) && destSpecular ? destSpecular.offset : -1;
        verifyGuestRange(memory.into, base, end - base, 'write');
        output = memory.into;
        fog = fogOf;
        // One executed in the middle of an execute buffer leaves it its own.
        const outer = guest;
        guest = memory.from;
        try
        {
            return core.process(count, +alias, +trailing) ? DDERR_OUTOFMEMORY : D3D_OK;
        }
        finally
        {
            output = fog = null;
            guest = outer;
        }
    }

    return { process,
        /** @param {any} from @param {number} address @param {number} at @param {number} stop
         * @param {number} end @param {any} actions */
        execute(from, address, at, stop, end, actions){
            if (at < 0 || stop < at || end < stop || address < 0 || address + end > 0x100000000)
            {
                return DDERR_INVALIDPARAMS;
            }
            start = address;
            execute = actions;
            guest = from;
            try
            {
                return core.execute(at, stop, end) >>> 0;
            }
            finally
            {
                execute = guest = null;
            }
        },
    };
}
