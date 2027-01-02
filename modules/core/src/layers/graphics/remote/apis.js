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
 * A part: `PLAY`, the played device of a root by its API; the rest is what the page's debug
 * switches set and read.
 *
 * @typedef {{ PLAY: Record<string, (services: any) => any> }
 *     & Partial<typeof import('./plays-d3d.js')>
 *     & Partial<Pick<typeof import('./plays-d3d9-rust.js'), 'spentLine'>>
 *     & Partial<typeof import('./plays-opengl-rust.js')>} PlayedPart
 */

/** Whether Direct3D 7 to 9's renderer in JavaScript is here: in the tree, for the gates, and in no
 * package (`scripts/build.mjs`). */
const SCRIPTED = import.meta.BOTTLIFY_D3D_SCRIPT !== false;
/** The build leaves out what an `import()` names only where the flag itself stands before it.
 * @type {() => Promise<PlayedPart>} */
const direct3d = import.meta.BOTTLIFY_D3D_SCRIPT === false
    ? ()=>Promise.reject(new Error('a package draws Direct3D 7 to 9 in Rust alone'))
    : ()=>import('./plays-d3d.js');

/** In JavaScript, for the gates and a test that asks by `false`: the others have none.
 * @type {Readonly<Record<string, () => Promise<PlayedPart>>>} */
export const PLAYED_APIS = Object.freeze({ d3d7: direct3d, d3d8: direct3d, d3d9: direct3d });

/** @typedef {boolean | 'direct3d10'} RustAsked  `graphics.rust` */

/** What draws in every run, in Rust. @type {Readonly<Record<string, () => Promise<PlayedPart>>>} */
export const RUST_APIS = Object.freeze({
    d3d7: ()=>import('./plays-d3d9-rust.js'),
    d3d8: ()=>import('./plays-d3d9-rust.js'),
    d3d9: ()=>import('./plays-d3d9-rust.js'),
    d3d10: ()=>import('./plays-d3d10.js'),
    opengl: ()=>import('./plays-opengl-rust.js'),
});

/** Whether an API is drawn in Rust. @param {RustAsked | undefined} asked @param {string} api */
export const drawnInRust = (asked, api)=>
    asked !== false || !SCRIPTED || !Object.hasOwn(PLAYED_APIS, api);
