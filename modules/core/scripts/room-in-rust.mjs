/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bundle without the JavaScript that Cellar places room by where WebAssembly does not reach: a
 * run of ours is one shared `WebAssembly.Memory`, whose room Cellar's crate places, so the other
 * side would be code a thread loads and never runs.
 */

/** Cellar's module of that side. */
export const PLAIN = /[\\/]src[\\/]buddy-plain\.js$/;

/** @returns {import('esbuild').Plugin} */
export const roomInRust = ()=>({ name: 'room-in-rust', setup(build){
    build.onLoad({ filter: PLAIN }, ()=>({ contents: `export function createPlainBuddy(){
    throw new Error('Cellar: room asked for where its crate does not reach: a buffer that is no'
        + ' shared WebAssembly memory, or a page that lets no WebAssembly be compiled');
}` }));
} });
