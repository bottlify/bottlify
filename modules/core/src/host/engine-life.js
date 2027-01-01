/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether the thread of an engine the page ended is over. `terminate()`
 * answers at once and says nothing after, and the thread goes on for a while with its files open,
 * which the next engine is to open. A lock of the browser's own is let go of as its holder's
 * thread is gone: the engine's worker holds one by its own name.
 *
 * cold: once a program
 */

import { LAST_TURN_MS } from '../system/open-worker.js';

const locksHere = ()=>/** @type {any} */ (globalThis).navigator?.locks;

/** A name for an engine's worker, no other's: another tab of the origin has engines too. */
export const engineName = ()=>`bottlify engine ${Math.random()} ${Math.random()}`;

/** This worker's life, held by its name for as long as its thread is there. @param {string} name */
export const holdEngineLife = name=>{
    name && locksHere()?.request(name, ()=>new Promise(()=>{})).catch(()=>{});
};

/**
 * Settles once the thread of the worker of `name`, which was told to end, is over.
 *
 * @param {string} name @returns {Promise<void>}
 */
export const engineOver = name=>new Promise(resolve=>{
    const waited = ()=>void setTimeout(resolve, LAST_TURN_MS);
    const locks = locksHere();
    locks ? locks.request(name, ()=>resolve()).catch(waited) : waited();
});
