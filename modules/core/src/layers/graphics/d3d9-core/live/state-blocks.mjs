/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { COMMANDS, commandSlot, runCommands } from '../../d3d9/commands.js';
import { D3DSBT } from '../../d3d9/stateblock.js';
import { putBytes } from '../../internal/guest-span.js';
import { VALUE_SLOTS } from './block-values.mjs';

const capture = commandSlot('StateBlock.Capture');
const apply = commandSlot('StateBlock.Apply');
/** @type {any[]} */
const bySlot = [];
for (const [name, entry] of Object.entries(COMMANDS))
{
    bySlot[commandSlot(name)] = entry;
}
/** @param {any} object */
const isBlock = object=>typeof object?.Apply === 'function' && typeof object.Capture === 'function';
/**
 * Compile once per Capture, never on a repeated Apply. Keep actual COM references,
 * not numeric guest pointers that may be reused after a block is released.
 *
 * @param {any} probe @param {import('./block-values.mjs').RecordedValues} values
 * @param {any} bound @param {boolean} current  the values are the device's of now
 */
function compile(probe, values, bound, current){
    const words = values.words.slice();
    /** @type {any[]} */
    const refs = [];
    /**
     * @param {string} name
     * @param {...number} args
     */
    function add(name, ...args){
        words.push(commandSlot(name), 8 + args.length * 4, ...args);
        for (const index of COMMANDS[name].objects ?? [])
        {
            refs.push(args[index]);
            words[words.length - args.length + index] = 0;
        }
    }
    for (const [i, v] of bound.textures)
    {
        add('SetTexture', i, v);
    }
    for (const [i, v] of bound.streams)
    {
        add('SetStreamSource', i, v.buffer, v.offset, v.stride);
    }
    for (const [i, v] of bound.streamFrequencies)
    {
        add('SetStreamSourceFreq', i, v);
    }
    const decl = bound.vertexDeclaration;
    if (decl?.fvf)
    {
        add('SetFVF', decl.fvf);
    }
    else if (decl?.declaration)
    {
        add('SetVertexDeclaration', decl.declaration);
    }
    if (bound.indices !== undefined)
    {
        add('SetIndices', bound.indices);
    }
    for (const stage of ['vertex', 'pixel'])
    {
        const name = stage === 'vertex' ? 'SetVertexShader' : 'SetPixelShader';
        if (bound[stage+'Shader'] !== undefined)
        {
            add(name, bound[stage+'Shader']);
        }
    }
    for (const [index, { light, enabled }] of values.lights)
    {
        if (current && probe.fixedWords(3, index))
        {
            add('SetLight', index, 0, ...Array(26).fill(0));
        }
        else if (!current && light)
        {
            words.push(...light);
        }
        add('LightEnable', index, enabled);
    }
    const bytes = new Uint8Array(Uint32Array.from(words).buffer);
    if (current)
    {
        probe.captureBlock(bytes);
    }
    return { bytes, refs };
}

/** @param {any} device @param {any} probe @param {any} pipe @param {string[]} individual
 * @param {(record: ArrayLike<number>) => void} take  keeps a value's record for the block being
 *     recorded (`block-values.mjs`) */
export function stateBlocks(device, probe, pipe, individual, take){
    // COM accumulates the shape of a recorded block. No rendering backend is
    // attached to this device. Non-recordable commands remain on the Rust path.
    const recorded = new Map();
    const setters = new Set(VALUE_SLOTS);
    for (const name of individual)
    {
        if (name.startsWith('Set') && !['SetRenderTarget', 'SetDepthStencilSurface'].includes(name)
            || name === 'LightEnable')
        {
            recorded.set(name, device[name]);
            setters.add(commandSlot(name));
        }
    }
    const { CreateStateBlock, BeginStateBlock, EndStateBlock, commands } = device;
    let recording = false;
    /** @param {any} block @param {boolean} current @param {number} [type] */
    function wrap(block, current, type){
        const { bound, values, Capture, Apply } = block;
        if (type === D3DSBT.ALL)
        {
            for (const key of probe.fixedKeys(false))
            {
                values.name('SetTransform', [key, 0], 16);
            }
        }
        if (type === D3DSBT.ALL || type === D3DSBT.VERTEXSTATE)
        {
            for (const index of probe.fixedKeys(true))
            {
                values.lights.set(index, { light: null, enabled: 0 });
            }
        }
        let packet = compile(probe, values, bound, current);
        block.Capture = ()=>{
            const hr = Capture();
            if (hr === 0)
            {
                packet = compile(probe, values, bound, true);
            }
            return hr;
        };
        block.Apply = ()=>{
            const hr = Apply();
            if (hr === 0 && packet.bytes.length)
            {
                pipe.send(packet.bytes, packet.refs);
            }
            return hr;
        };
        device.commands = dispatch;
    }

    /** @param {any} bytes @param {any} [refs] */
    function dispatch(bytes, refs = [], from = 0, to = bytes.byteLength){
        if (!recording && !refs.some(isBlock))
        {
            return commands(bytes, refs, from, to);
        }
        const data = new Uint8Array(to - from);
        putBytes(data, 0, bytes, from, to - from);
        const words = new Uint32Array(data.buffer);
        let head = 0, start = 0, object = 0, total = 0;
        for (let at = 0; at < words.length;)
        {
            const slot = words[at], n = words[at+1];
            const entry = bySlot[slot];
            if (!entry || !n || n % 4 || n < 8 || at+n/4 > words.length)
            {
                throw new Error('Invalid D3D9 state block packet');
            }
            if (recording && setters.has(slot))
            {
                if (head < at)
                {
                    total += commands(data, refs.slice(start, object), head*4, at*4);
                }
                const next = object + (entry.objects?.length ?? 0);
                // Only setters are kept here. Scene, draw and copy commands go
                // through the normal Rust device even inside BeginStateBlock.
                if (VALUE_SLOTS.has(slot))
                {
                    take(words.subarray(at, at + n/4));
                    total++;
                }
                else
                {
                    total += runCommands(device, data, refs.slice(object, next), (name, hr)=>{
                        throw new Error('D3D9 block recording rejected ' + name + ' with ' + hr);
                    }, at*4, at*4+n);
                }
                start = object = next;
                head = at + n/4;
            }
            else if (slot === apply || slot === capture)
            {
                if (head < at)
                {
                    total += commands(data, refs.slice(start, object), head*4, at*4);
                }
                const block = refs[object++];
                if (n !== 12 || !isBlock(block))
                {
                    throw new Error('Invalid D3D9 state block object');
                }
                if (slot === apply)
                {
                    block.Apply();
                }
                else
                {
                    block.Capture();
                }
                start = object;
                head = at + n/4;
                total++;
            }
            else
            {
                object += entry.objects?.length ?? 0;
            }
            at += n/4;
        }
        if (object !== refs.length)
        {
            throw new Error('D3D9 state block reference count mismatch');
        }
        if (head < words.length)
        {
            total += commands(data, refs.slice(start), head*4, data.length);
        }
        return total;
    }

    return ()=>{
        const active = new Map();
        for (const name of recorded.keys())
        {
            active.set(name, device[name]);
        }
        device.CreateStateBlock = (/** @type {any} */ type, /** @type {any} */ out)=>{
            const hr = CreateStateBlock.call(device, type, out);
            if (hr === 0)
            {
                wrap(out.block, true, type);
            }
            return hr;
        };
        device.BeginStateBlock = ()=>{
            const hr = BeginStateBlock.call(device);
            if (hr === 0)
            {
                recording = true;
                device.commands = dispatch;
                recorded.forEach((f, name)=>{ device[name] = f; });
            }
            return hr;
        };
        device.EndStateBlock = (/** @type {any} */ out)=>{
            const hr = EndStateBlock.call(device, out);
            if (hr === 0)
            {
                recording = false;
                active.forEach((f, name)=>{ device[name] = f; });
                wrap(out.block, false);
            }
            return hr;
        };
    };
}
