/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bundle without the JavaScript that Cellar has where WebAssembly does not reach: a run of ours
 * is one shared `WebAssembly.Memory`, whose room is placed and whose bodies are entered by
 * Cellar's crate, so the other side would be code a thread loads and never runs.
 */

/** Cellar's modules of that side, each by what it gives. */
const PLAIN = Object.freeze({ 'buddy-plain': 'createPlainBuddy', 'cache-plain': 'plainEntering' });
/** Their files. */
export const PLAIN_FILE = /[\\/]src[\\/](buddy|cache)-plain\.js$/;

/** @returns {import('esbuild').Plugin} */
export const roomInRust = ()=>({ name: 'room-in-rust', setup(build){
    build.onLoad({ filter: PLAIN_FILE }, ({ path })=>{
        const [name] = /** @type {RegExpExecArray} */ (/\w+-plain(?=\.js$)/.exec(path));
        return { contents: `export function ${PLAIN[/** @type {keyof typeof PLAIN} */ (name)]}(){
    throw new Error('Cellar: asked for where its crate does not reach: a buffer that is no'
        + ' shared WebAssembly memory, or a page that lets no WebAssembly be compiled');
}` };
    });
} });
