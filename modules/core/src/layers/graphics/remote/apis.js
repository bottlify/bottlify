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

/** Whether Direct3D 7 to 9's renderer in JavaScript is here: in the tree, for the gates, and in no
 * package (`scripts/build.mjs`). */
const SCRIPTED = import.meta.BOTTLIFY_D3D_SCRIPT !== false;
/** The build leaves out what an `import()` names only where the flag itself stands before it.
 * @type {() => Promise<PlayedPart>} */
const direct3d = import.meta.BOTTLIFY_D3D_SCRIPT === false
    ? ()=>Promise.reject(new Error('a package draws Direct3D 7 to 9 in Rust alone'))
    : ()=>import('./plays-d3d.js');

/** @type {Readonly<Record<string, () => Promise<PlayedPart>>>} */
export const PLAYED_APIS = Object.freeze({
    d3d7: direct3d,
    d3d8: direct3d,
    d3d9: direct3d,
    // In Rust, whatever a run asks for.
    d3d10: ()=>import('./plays-d3d10.js'),
    opengl: ()=>import('./plays-opengl.js'),
});

/** @typedef {boolean | 'direct3d' | 'direct3d9' | 'direct3d10' | 'opengl' | 'opengl-whole'} RustAsked  `graphics.rust` */

/**
 * The same in Rust, for the APIs that have both: in place of the part above, never beside it,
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
/** What each name asks for beside Direct3D, which is so whatever is asked.
 * @type {Readonly<Record<string, readonly string[]>>} */
const ASKED = Object.freeze({ direct3d: [], direct3d9: [], direct3d10: [], opengl: ['opengl'],
    'opengl-whole': ['opengl'] });
/** Whether the program's OpenGL is answered by the core that draws it, with no JavaScript to draw
 * what that leaves. @param {RustAsked | undefined} asked */
export const answersInRust = asked=>asked === 'opengl-whole';

/** The APIs of `RUST_APIS` with no other renderer. Direct3D 10 and 11 have one in all. */
export const DIRECT3D = new Set(['d3d7', 'd3d8', 'd3d9']);

/**
 * Whether what plays an API is loaded in place of `PLAYED_APIS`'s, of either width of pointer.
 * Direct3D 7 to 9 always are, but where a test says `false`, and OpenGL in a run that says nothing.
 *
 * @param {RustAsked | undefined} asked  `graphics.rust`
 * @param {string} api
 */
export const drawnInRust = (asked, api)=>(DIRECT3D.has(api) ? !SCRIPTED || asked !== false
    : Object.hasOwn(RUST_APIS, api) && (asked === undefined || asked === true
        || (asked !== false && ASKED[asked]?.includes(api) === true)));
