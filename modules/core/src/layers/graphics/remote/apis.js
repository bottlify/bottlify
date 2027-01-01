/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays each API's roots with, its code loaded when a
 * program's library is brought (`worker.js` `bring`) or, at the latest, when a root of
 * it comes: a program draws through one API, and the rest were most of what the worker
 * held. A part is one file with one import here: the bundler cuts what several lazy
 * imports share into as many files, each a request.
 */

/**
 * A part: `PLAY`, the played device of a root by its API; the rest is what the page's
 * debug switches set and read.
 *
 * @typedef {{ PLAY: Record<string, (services: any) => any> }
 *     & Partial<typeof import('./plays-d3d.js')>
 *     & Partial<Pick<typeof import('./plays-d3d9-rust.js'), 'spentLine'>>
 *     & Partial<typeof import('./plays-opengl.js')>} PlayedPart
 */

/** @type {() => Promise<PlayedPart>} */
const direct3d = ()=>import('./plays-d3d.js');

/** @type {Readonly<Record<string, () => Promise<PlayedPart>>>} */
export const PLAYED_APIS = Object.freeze({
    d3d7: direct3d,
    d3d8: direct3d,
    d3d9: direct3d,
    d3d10: ()=>import('./plays-d3d10.js'),
    opengl: ()=>import('./plays-opengl.js'),
});

/** @typedef {boolean | 'direct3d' | 'direct3d9' | 'opengl'} RustAsked  `graphics.rust` */

/**
 * The same in Rust, for the APIs that have it: loaded in place of the part above, never beside it,
 * where the run asks for it (`graphics.rust`, `drawnInRust`).
 *
 * @type {Readonly<Record<string, () => Promise<PlayedPart>>>}
 */
export const RUST_APIS = Object.freeze({
    d3d7: ()=>import('./plays-d3d9-rust.js'),
    d3d8: ()=>import('./plays-d3d9-rust.js'),
    d3d9: ()=>import('./plays-d3d9-rust.js'),
    opengl: ()=>import('./plays-opengl-rust.js'),
});

/**
 * Whether a process draws an API in Rust. The modules address 32 bits: OpenGL's takes a 64-bit
 * process's pointer in two parts (`opengl-core/live/far.mjs`), Direct3D 9's takes none yet, and
 * such a process draws it in JavaScript. A run that says nothing draws all of them in Rust, but
 * OpenGL for a program that asked for GLSL before it drew: the Rust has not all of that language
 * yet (roadmap/opengl-rust-default.md).
 *
 * @param {RustAsked | undefined} asked  `graphics.rust`
 * @param {string} api @param {number} pointerSize
 * @param {boolean} [shaders]  GLSL was asked for
 */
export const drawnInRust = (asked, api, pointerSize, shaders = false)=>
    (pointerSize === 4 || api === 'opengl') && Object.hasOwn(RUST_APIS, api)
    && (asked === undefined ? api !== 'opengl' || !shaders
        : asked === true || (asked === 'direct3d' ? api !== 'opengl'
            : asked === (api === 'd3d9' ? 'direct3d9' : api)));
