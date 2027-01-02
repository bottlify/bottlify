/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What answers a program's OpenGL in Rust, its core as a model of the one that draws
 * (`../api-code.js`). */

import { createRustRoot } from '../opengl-core/live/bridge.mjs';
import { glslPrograms } from '../opengl/context-glsl.js';
import { openglRust } from '../remote/opengl-rust.js';

const noDevice = ()=>{
    throw new Error('OpenGL answered in Rust asked for a device of its own');
};
const linked = ()=>{
    glslPrograms.linked++;
};
/**
 * What makes the contexts of a recorded root.
 *
 * @param {any} run  whose memory they lie in
 * @param {(given: any) => any} factory  `createOpenglRoot`, for a context on a bitmap, which the
 *     processor draws
 */
export const openglModel = (run, factory)=>{
    const root = (/** @type {any} */ given)=>
        // cold: once a process, and so is what follows.
        createRustRoot({ ...given, run, linked }, openglRust, noDevice);
    // cold: as above.
    return Object.assign(root, { onBitmaps: factory });
};
