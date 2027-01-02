/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../d3d9/commands.js';
import { individual, packets } from './packets.mjs';
import { after } from './resources.mjs';

/** @param {any} device @param {any} probe @param {any} identify @param {any} set */
export function legacyBlocks(device, probe, identify, set){
    // Begin/End record into the COM object, which keeps the referenced objects
    // alive. Only the completed template crosses into the native arena.
    const originals = new Map();
    for (const name of [...individual, 'SetVertexShaderConstant', 'SetPixelShaderConstant'])
    {
        if (name.startsWith('Set') && name !== 'SetRenderTarget' || name === 'LightEnable')
        {
            originals.set(name, device[name]);
        }
    }
    let recording = false;
    /** @param {number} handle @param {boolean} current */
    function save(handle, current){
        const r = device.stateBlocks.get(handle);
        const words = [0];
        /** @param {string} name @param {...number} args */
        function add(name, ...args){
            words.push(commandSlot(name), 8 + args.length * 4, ...args);
        }
        /** @param {any} obj */
        const ref = obj=>obj ? identify(obj) : 0;
        for (const [k, v] of r.renderStates)
        {
            add('SetRenderState', k, v);
        }
        for (const [k, v] of r.stageStates)
        {
            add('SetTextureStageState', k >>> 8, k & 255, v);
        }
        if (r.textures)
        {
            for (const [stage, texture] of r.textures)
            {
                add('SetTexture', stage, ref(texture));
            }
            for (const [stage, stream] of r.streams)
            {
                add('SetStreamSource', stage, ref(stream.buffer), stream.stride);
            }
            if (r.indices)
            {
                add('SetIndices', ref(r.indices.buffer), r.indices.base);
            }
        }
        const input = new Uint8Array(128);
        const writer = packets({ input, replayDirect(n = 0){
            words.push(...new Uint32Array(input.buffer, 0, n / 4));
            return 1;
        } });
        for (const [k, v] of r.transforms)
        {
            writer.single('SetTransform', [k, v]);
        }
        if (r.material)
        {
            writer.single('SetMaterial', [r.material]);
        }
        if (r.viewport)
        {
            const v = r.viewport.rect;
            writer.single('SetViewport', [{ X: v.x, Y: v.y, Width: v.width, Height: v.height,
                MinZ: v.minDepth, MaxZ: v.maxDepth }]);
        }
        for (const [i, v] of r.clipPlanes ?? [])
        {
            writer.single('SetClipPlane', [i, v]);
        }
        for (const [i, v] of r.lights ?? [])
        {
            if (v.light)
            {
                writer.single('SetLight', [i, v.light]);
            }
            else if (current && probe.fixedWords(3, i))
            {
                add('SetLight', i, 0, ...Array(26).fill(0));
            }
            if (v.enabled !== undefined || current)
            {
                add('LightEnable', i, +!!v.enabled);
            }
        }
        for (const stage of ['vertex', 'pixel'])
        {
            const name = stage === 'vertex' ? 'SetVertexShader' : 'SetPixelShader';
            if (r[stage + 'Shader'] !== undefined)
            {
                add(name, r[stage + 'Shader']);
            }
            for (const [i, v] of r[stage + 'Constants'] ?? [])
            {
                writer.single(name + 'ConstantF', [i, v, 1]);
            }
        }
        words.push(...words.slice(1));
        probe.saveLegacy(2, handle, words);
    }

    /** @param {string} name @param {number} handle */
    function send(name, handle){
        const bytes = new Uint8Array(Uint32Array.of(set.commandSlot(name), 12, handle).buffer);
        device.commands(bytes);
        return 0;
    }
    after(device, 'CreateStateBlock', (type = 0, /** @type {any} */ out)=>{
        const block = device.stateBlocks.get(out.handle);
        if (type === 1 || (!block.textures && type === 3))
        {
            for (const key of probe.fixedKeys(false))
            {
                block.transforms.set(key, new Float32Array(16));
            }
        }
        if (block.lights && (type === 1 || type === 3))
        {
            for (const index of probe.fixedKeys(true))
            {
                block.lights.set(index, { enabled: false });
            }
        }
        save(out.handle, true);
        send('CaptureStateBlock', out.handle);
    });
    after(device, 'DeleteStateBlock', (id = 0)=>probe.saveLegacy(2, id, []));
    after(device, 'BeginStateBlock', ()=>{ recording = true; });
    after(device, 'EndStateBlock', (/** @type {any} */ out)=>{
        recording = false;
        save(out.handle, false);
    });
    for (const name of ['ApplyStateBlock', 'CaptureStateBlock'])
    {
        const original = device[name];
        device[name] = (id = 0)=>recording || !device.stateBlocks.has(id)
            ? original.call(device, id) : send(name, id);
    }
    return ()=>{
        for (const [name, original] of originals)
        {
            const active = device[name];
            if (!original || active === original)
            {
                continue;
            }
            device[name] = function(/** @type {any[]} */ ...args){
                return (recording ? original : active).apply(this, args);
            };
        }
    };
}
