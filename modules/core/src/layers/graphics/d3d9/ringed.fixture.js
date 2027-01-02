/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device whose setters and draws wait and are given it as the records of one run, as the
 * guest's command ring carries them (`commands.js`), where the same calls made one by one are a
 * packet each: what a device keeps from call to call within a run only a run shows.
 */

import assert from 'node:assert/strict';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { D3D_OK } from './constants.js';
import { D3D9_COMMANDS } from './commands.js';

/** Where a record says that a vector follows it; any address but null. */
const HERE = 1;
/** @param {ArrayLike<number>} values */
const floats = values=>new Uint32Array(Float32Array.from(values).buffer);
/** @param {ArrayBufferView} values  constants as the seam hands them over */
const wordsOf = ({ buffer, byteOffset, byteLength })=>
    new Uint32Array(buffer.slice(byteOffset, byteOffset + byteLength));

/** @typedef {{ args: number[], data?: ArrayLike<number>, objects?: any[] }} Written */
/** @param {any[]} args @returns {Written} */
const plain = args=>({ args });
/** @param {number} start @param {any} values @param {number} count @returns {Written} */
const constants = (start, values, count)=>({ args: [start, HERE, count],
    data: wordsOf(Array.isArray(values) ? Float32Array.from(values) : values) });

/** How each call is written. @type {Record<string, (...args: any[]) => Written>} */
const SHARED = {
    SetRenderState: (...args)=>plain(args),
    DrawPrimitive: (...args)=>plain(args),
    SetTransform: (which, matrix)=>({ args: [which, HERE], data: floats(matrix) }),
    SetClipPlane: (index, plane)=>({ args: [index, HERE], data: floats(plane) }),
    SetViewport: view=>({ args: [HERE], data: [view.X, view.Y, view.Width, view.Height,
        ...floats([view.MinZ, view.MaxZ])] }),
};
/** @param {any} object @returns {Written} */
const ofObject = object=>({ args: [object ? HERE : 0], objects: [object] });
const WRITTEN = {
    8: { ...SHARED, ...Object.fromEntries(['SetVertexShader', 'SetPixelShader',
        'ApplyStateBlock', 'CaptureStateBlock'].map(name=>
        [name, (/** @type {any[]} */ ...args)=>plain(args)])),
    SetVertexShaderConstant: constants, SetPixelShaderConstant: constants },
    9: { ...SHARED, SetVertexShader: ofObject, SetPixelShader: ofObject,
        // A state block's own calls, which the device's ring carries: of the block given.
        'StateBlock.Capture': ofObject, 'StateBlock.Apply': ofObject,
        ...Object.fromEntries(['Vertex', 'Pixel'].flatMap(stage=>['F', 'I', 'B'].map(kind=>
            [`Set${stage}ShaderConstant${kind}`, constants]))) },
};

/**
 * `device` with those calls held for a run, which any other call of it sends first.
 *
 * @param {any} device @param {8 | 9} version @returns {any}
 */
export function ringed(device, version){
    const { commandSlot: slotOf } = version === 8 ? D3D8_COMMANDS : D3D9_COMMANDS;
    /** @type {number[]} */
    let records = [];
    /** @type {any[]} */
    let objects = [];
    let calls = 0;
    const send = ()=>{
        if (calls > 0)
        {
            const run = new Uint8Array(Uint32Array.from(records).buffer), made = calls;
            const named = objects;
            [records, objects, calls] = [[], [], 0];
            assert.equal(device.commands(run, named), made, 'every record was a call');
        }
    };
    /** @type {Record<string, (...args: any[]) => Written>} */
    const written = WRITTEN[version];
    return new Proxy(device, { get(target, name){
        const write = written[String(name)];
        if (write)
        {
            return (/** @type {any[]} */ ...args)=>{
                const { args: words, data = [], objects: named = [] } = write(...args);
                records.push(slotOf(String(name)), (2 + words.length + data.length) * 4, ...words,
                    ...Array.from(data));
                objects.push(...named);
                calls++;
                return D3D_OK;
            };
        }
        const own = target[name];
        return typeof own !== 'function' ? own : (/** @type {any[]} */ ...args)=>{
            send();
            return own.apply(target, args);
        };
    } });
}
