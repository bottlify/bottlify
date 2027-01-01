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

/** @typedef {boolean | 'direct3d' | 'direct3d9' | 'direct3d10' | 'direct3d10-census'
 *     | 'opengl'} RustAsked  `graphics.rust` */

/** Direct3D 10 and 11 drawn by their core whole, and not their shaders alone. */
const WHOLE = 'd3d10-whole';
/** What that core has not, counted beside the JavaScript. */
const CENSUS = 'd3d10-census';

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
    [WHOLE]: ()=>import('./plays-d3d10-whole.js'),
    [CENSUS]: ()=>import('./plays-d3d10-census.js'),
    opengl: ()=>import('./plays-opengl-rust.js'),
});
/** What each name asks for. @type {Readonly<Record<string, readonly string[]>>} */
const ASKED = Object.freeze({ direct3d: ['d3d7', 'd3d8', 'd3d9'], direct3d9: ['d3d9'],
    direct3d10: ['d3d10'], 'direct3d10-census': ['d3d10'], opengl: ['opengl'] });

/** Which of `RUST_APIS` plays an API a run asked for so.
 * @param {RustAsked | undefined} asked @param {string} api */
export const rustPartOf = (asked, api)=>(api !== 'd3d10' ? api : asked === 'direct3d10' ? WHOLE
    : asked === 'direct3d10-census' ? CENSUS : api);

/**
 * Whether a process draws an API in Rust, of either width of pointer: OpenGL's module takes a
 * 64-bit one in two parts (`opengl-core/live/far.mjs`), Direct3D 7 to 9's reads nothing by an
 * address, and Direct3D 10 and 11's names a place by all of it. A run that says nothing
 * draws all in Rust but those, and OpenGL for a program that asked for GLSL before it drew
 * (roadmap/opengl-rust-default.md).
 *
 * @param {RustAsked | undefined} asked  `graphics.rust`
 * @param {string} api @param {boolean} [shaders]  GLSL was asked for
 */
export const drawnInRust = (asked, api, shaders = false)=>
    Object.hasOwn(RUST_APIS, api)
    && (asked === undefined ? api !== 'd3d10' && (api !== 'opengl' || !shaders)
        : asked === true || (asked !== false && ASKED[asked]?.includes(api) === true));
