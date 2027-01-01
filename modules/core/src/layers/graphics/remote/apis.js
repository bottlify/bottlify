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
 * A part: `PLAY`, the played device of a root by its API; `DRAWS`, what a report says draws it
 * where it is not Rust throughout; the rest is what the page's debug switches set and read.
 *
 * @typedef {{ PLAY: Record<string, (services: any) => any>, DRAWS?: string }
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

/** @typedef {boolean | 'direct3d' | 'direct3d9' | 'direct3d10' | 'opengl'} RustAsked
 *     `graphics.rust` */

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
    d3d10: ()=>import('./plays-d3d10-rust.js'),
    opengl: ()=>import('./plays-opengl-rust.js'),
});
/** What each name asks for. @type {Readonly<Record<string, readonly string[]>>} */
const ASKED = Object.freeze({ direct3d: ['d3d7', 'd3d8', 'd3d9'], direct3d9: ['d3d9'],
    direct3d10: ['d3d10'], opengl: ['opengl'] });
/** Those whose Rust takes a 64-bit process's addresses, or is given none. */
const OF_ANY_WIDTH = Object.freeze(['d3d10', 'opengl']);

/**
 * Whether a process draws an API in Rust. OpenGL's takes a 64-bit process's pointer in two parts
 * (`opengl-core/live/far.mjs`), Direct3D 9's takes none yet, and such a process draws it in
 * JavaScript; Direct3D 10 and 11's is its shaders so far, which hold no address. A run that says
 * nothing draws all in Rust but those, and OpenGL for a program that asked, before it drew, for
 * what goes with a shader and is not drawn in Rust yet (`opengl.js` UNDRAWN).
 *
 * @param {RustAsked | undefined} asked  `graphics.rust`
 * @param {string} api @param {number} pointerSize @param {boolean} [undrawn]  that was asked for
 */
export const drawnInRust = (asked, api, pointerSize, undrawn = false)=>
    (pointerSize === 4 || OF_ANY_WIDTH.includes(api)) && Object.hasOwn(RUST_APIS, api)
    && (asked === undefined ? api !== 'd3d10' && (api !== 'opengl' || !undrawn)
        : asked === true || (asked !== false && ASKED[asked]?.includes(api) === true));
