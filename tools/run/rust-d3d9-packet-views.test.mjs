/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packets } from '../../modules/core/src/layers/graphics/d3d9-core/live/packets.mjs';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';

/** @param {any} n */
const bits = n=>new Uint32Array(Float32Array.of(n).buffer)[0];

function setup(){
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 3 });
    const probe = {
        input: new Uint8Array(memory.buffer, 32, 256),
        /** @param {number} length @param {any} refs */
        replayDirect(length, refs){
            const words = new Uint32Array(this.input.buffer, this.input.byteOffset, length/4);
            assert.equal(words[1], length);
            return [...words, ...refs];
        },
    };
    const pipe = packets(probe, (/** @type {any} */ obj)=>{
        memory.grow(1);
        probe.input = new Uint8Array(memory.buffer, 96, 256);
        return obj.id;
    });
    /** @param {string} name @param {any} args @param {any} data @param {any} [refs] */
    function check(name, args, data, refs = []){
        assert.deepEqual(pipe.single(name, args),
            [commandSlot(name), 8+data.length*4, ...data, ...refs]);
    }
    return { check, probe };
}

test('direct packets refresh all typed views after identifying a resource grows memory', ()=>{
    const { check, probe } = setup();
    for (let i = 0; i < 2; i++)
    {
        const mat = Float32Array.from({ length: 16 }, (_, j)=>j+i/4);
        const plane = [-1, 0, 0.125, 1];
        check('SetTransform', [256, mat], [256, 0, ...Array.from(mat, bits)]);
        check('SetClipPlane', [3, plane], [3, 0, ...plane.map(bits)]);
        assert.throws(()=>check('SetClipPlane', [0, mat], []), RangeError);
        if (!i)
        {
            check('SetTexture', [4, { id: 8 }], [4, 0], [8]);
        }
    }
    probe.input = new Uint8Array(probe.input.buffer, 2048, 128);
    check('SetScissorRect', [{ left: -1, top: 3, right: 12, bottom: 8 }],
        [0, 0xffffffff, 3, 12, 8]);
});

test('direct viewport keeps exact depth bits and clears stale values across calls', ()=>{
    const { check } = setup();
    const vp = { X: 2, Y: 4, Width: 900, Height: 550 };
    const rect = [0, 2, 4, 900, 550];
    check('SetViewport', [{ ...vp, MinZWord: 0x7fa00007, MaxZWord: 0,
        MinZ: 0.5, MaxZ: 0.75 }], [...rect, 0x7fa00007, 0]);
    check('SetViewport', [vp], [...rect, 0, bits(1)]);
    check('SetViewport', [{ ...vp, MinZ: -0, MaxZ: 0.6 }], [...rect, bits(-0), bits(0.6)]);
});

test('direct lights and materials keep distinct color order and field widths', ()=>{
    const { check } = setup();
    /** @param {any} r */
    const color = r=>({ r, g: r+1, b: r+2, a: r+3 });
    const props = { Diffuse: color(1), Ambient: color(5), Specular: color(9),
        Emissive: color(13), Power: 17 };
    check('SetMaterial', [props], [0, ...Array.from({ length: 17 }, (_, i)=>bits(i+1))]);
    check('SetLight', [9, { ...props, Type: 3, Position: { x: 13, y: 14, z: 15 },
        Direction: { x: 16, y: 17, z: 18 }, Range: 19, Falloff: 20, Attenuation0: 21,
        Attenuation1: 22, Attenuation2: 23, Theta: 24, Phi: 25 }],
    [9, 0, 3, ...[1, 2, 3, 4, 9, 10, 11, 12, 5, 6, 7, 8,
        13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25].map(bits)]);
});
