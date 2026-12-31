/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GL } from '../../modules/core/src/layers/graphics/opengl/constants.js';

/**
 * Interleaved position and UV; the texture and vertex store are uploaded once.
 * Each random frame permutes valid and invalid state changes around the same draw.
 * @param {{ gl: (name: string, ...args: number[]) => any,
 *     record: (name: string, ...args: number[]) => void, view: DataView,
 *     writing: (at: number, bytes: number) => void, random: boolean, seed: number }} options
 */
export function triangle({ gl, record, view, writing, random, seed }){
    const address = 0x10000;
    writing(address, 128);
    const vertices = [-0.8, -0.8, 0, 0, 0.8, -0.8, 1, 0, 0, 0.8, 0.5, 1];
    vertices.forEach((value, i)=>view.setFloat32(address + i * 4, value, true));
    gl('glGenBuffersARB', 1, address + 64);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, view.getUint32(address + 64, true));
    gl('glBufferDataARB', GL.ARRAY_BUFFER, vertices.length * 4, address, GL.STATIC_DRAW);
    gl('glGenTextures', 1, address + 68);
    gl('glBindTexture', GL.TEXTURE_2D, view.getUint32(address + 68, true));
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    [0xff0000ff, 0xff00ff00, 0xffff0000, 0xffffffff].forEach((rgba, i)=>
        view.setUint32(address + 80 + i * 4, rgba, true));
    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, address + 80);
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    gl('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
    gl('glVertexPointer', 2, GL.FLOAT, 16, 0);
    gl('glTexCoordPointer', 2, GL.FLOAT, 16, 8);
    gl('glEnable', GL.TEXTURE_2D);
    gl('glEnable', GL.STENCIL_TEST);
    const steps = [
        ()=>record('glStencilFunc', GL.ALWAYS, 1, 255),
        ()=>record('glStencilOp', GL.KEEP, GL.KEEP, GL.REPLACE),
        ()=>record('glEnable', GL.DEPTH_TEST),
        ()=>record('glDisable', GL.DEPTH_TEST),
        ()=>record('glDrawArrays', GL.TRIANGLES, 0, 3),
    ];
    if (random)
    {
        steps.push(()=>record('glDepthFunc', 0xffffffff),
            ()=>record('glEnable', 0xffffffff), ()=>record('glDrawArrays', GL.TRIANGLES, 0, -1));
    }
    return ()=>{
        gl('glClear', GL.COLOR_BUFFER_BIT | GL.STENCIL_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
        if (random)
        {
            for (let i = steps.length - 1; i > 0; i--)
            {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                const j = Math.floor(seed / 2 ** 32 * (i + 1));
                [steps[i], steps[j]] = [steps[j], steps[i]];
            }
        }
        for (const step of steps)
        {
            step();
        }
    };
}
