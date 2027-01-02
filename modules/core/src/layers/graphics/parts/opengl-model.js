/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What answers a program's OpenGL in Rust, its core as a model of the one that draws
 * (`../api-code.js`): brought where `graphics.rust` asks for it, and not otherwise. */

import { createRustRoot } from '../opengl-core/live/bridge.mjs';
import { openglRust } from '../remote/opengl-rust.js';

const noDevice = ()=>{
    throw new Error('OpenGL answered in Rust asked for a device of its own');
};
/**
 * What makes the contexts of a recorded root.
 *
 * @param {any} run  whose memory they lie in
 * @param {(given: any) => any} factory  `createOpenglRoot`, for a context on a bitmap, which the
 *     processor draws
 * @param {{ answered: number }} told  counts each context it makes
 */
export const openglModel = (run, factory, told)=>(/** @type {any} */ given)=>{
    // cold: once a process.
    const root = createRustRoot({ ...given, run }, openglRust, noDevice);
    const { CreateContext, close } = root;
    /** @type {any} */
    let bitmaps = null;
    root.CreateContext = (/** @type {any} */ options)=>{
        if (options?.processor)
        {
            bitmaps ??= factory(given);
            return bitmaps.CreateContext(options);
        }
        told.answered++;
        return CreateContext(options);
    };
    root.close = ()=>{
        close();
        bitmaps?.close?.();
    };
    return root;
};
