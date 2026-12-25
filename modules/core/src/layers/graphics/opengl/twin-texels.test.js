/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A context whose twin draws in a graphics worker keeps no texels: it reads of the program's
 * memory what the twin is to be lent, raises the errors, and makes nothing of an image - which
 * was unpacked, decoded or filled whole and dropped, on the engine's thread.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { TEX } from './formats.js';
import { createModelRenderer } from './gpu-model.js';
import { roomy } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createPort, observed } from '../../../system/port.js';
import { glRun } from './run.fixture.js';

const AT = 0x1000;
const SIDE = 64;
/** The least of an array that is an image's, all of these being larger. */
const IMAGE = 4096;
const DXT5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;

/** @type {Record<string, (gl: any) => any>} */
const CALLS = {
    'a float image': gl=>gl.glTexImage2D(GL.TEXTURE_2D, 0, TEX.RGBA16F, SIDE, SIDE, 0, GL.RGBA,
        GL.FLOAT, AT),
    'part of a float image': gl=>gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 8, 8, 40, 40, GL.RGBA,
        TEX.HALF_FLOAT, AT),
    'a volume': gl=>gl.glTexImage3D(GL.TEXTURE_3D, 0, GL.RGBA, 32, 32, 8, 0, GL.BGRA,
        GL.UNSIGNED_BYTE, AT),
    'two components for a legacy format': gl=>gl.glTexImage2D(GL.TEXTURE_2D, 1, GL.RGBA, 32, 32, 0,
        TEX.RG, GL.UNSIGNED_BYTE, AT),
    'a level cleared': gl=>gl.clearTexImage('glClearTexImage', 1, 0, null, GL.RGBA, GL.FLOAT, AT),
    'blocks': gl=>gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 2, DXT5, 16, 16, 0, 256, AT),
    'a rectangle of blocks': gl=>gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 2, 4, 4, 8, 8,
        DXT5, 64, AT),
    'a depth image of colours, refused': gl=>gl.glTexImage2D(GL.TEXTURE_2D, 3,
        GL.DEPTH_COMPONENT24, 8, 8, 0, GL.RGBA, GL.FLOAT, AT),
    'an image read': gl=>void gl.glGetTexImage(GL.TEXTURE_2D, 0, GL.RGBA, GL.FLOAT),
    'an image read of no layout': gl=>void gl.glGetTexImage(GL.TEXTURE_2D, 0,
        GL.DEPTH_COMPONENT, GL.FLOAT),
    'the picture read': gl=>void gl.glReadPixels(0, 0, SIDE, SIDE, GL.RGBA, GL.UNSIGNED_BYTE),
};

/** @param {boolean} keeps */
const side = keeps=>{
    const bytes = new Uint8Array(0x40000);
    /** @type {Set<number>} */
    let read = new Set();
    const guest = createPort(observed(portOver(bytes), { read: (address, length)=>{
        for (let at = address; at < address + length; at++)
        {
            read.add(at);
        }
    } }));
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        keepTexels: keeps, gpu: keeps ? undefined : /** @type {any} */ (createModelRenderer()),
        memory: { guest } }));
    gl.attach({ width: SIDE, height: SIDE, doubleBuffered: false, depthBits: 24 });
    gl.glPixelStorei(GL.UNPACK_ROW_LENGTH, 70);
    gl.glPixelStorei(GL.UNPACK_SKIP_ROWS, 2);
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glBindTexture(GL.TEXTURE_3D, 2);
    return { gl, taken: ()=>{
        const was = read;
        read = new Set();
        /** The bytes as ranges, which a failure can print. @type {string[]} */
        const ranges = [];
        const bytesRead = [...was].sort((a, b)=>a - b);
        for (let k = 0, from = 0; k < bytesRead.length; k++)
        {
            if (bytesRead[k + 1] !== bytesRead[k] + 1)
            {
                ranges.push(`${bytesRead[from]}-${bytesRead[k]}`);
                from = k + 1;
            }
        }
        return ranges.join(' ');
    } };
};

/** The bytes of the images made while `call` runs. @param {() => void} call */
const imagesMade = call=>{
    const real = globalThis.Uint8Array;
    let made = 0;
    globalThis.Uint8Array = /** @type {any} */ (new Proxy(real, { construct(target, args){
        made += typeof args[0] === 'number' && args[0] >= IMAGE ? args[0] : 0;
        return Reflect.construct(target, args);
    } }));
    try
    {
        call();
    }
    finally
    {
        globalThis.Uint8Array = real;
    }
    return made;
};

test('a context whose twin draws reads what the twin will and makes no image of it', ()=>{
    const [keeping, model] = [side(true), side(false)];
    for (const [name, call] of Object.entries(CALLS))
    {
        keeping.taken();
        call(keeping.gl);
        const error = keeping.gl.glGetError();
        const read = keeping.taken();
        model.taken();
        assert.equal(imagesMade(()=>call(model.gl)), 0, `${name}: an image made`);
        assert.equal(model.gl.glGetError(), error, name);
        assert.deepEqual(model.taken(), read, `${name}: read`);
    }
});
