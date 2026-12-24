/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A page file of one frame, its bytes in a buffer every thread of the test has.
 *
 * @param {SharedArrayBuffer} buffer
 */
export function keptIn(buffer){
    const kept = new Uint8Array(buffer);
    return {
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            kept.set(view);
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            view.set(kept);
            return true;
        },
        drop: ()=>true,
    };
}
