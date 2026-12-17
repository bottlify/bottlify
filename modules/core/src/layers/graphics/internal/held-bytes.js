/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes that lie in memory held in the run's cache (`cache/scratch.js` Held)
 * and are owned by whoever has the view - a texture level's texels or blocks,
 * handed from the level to the texel store and back. The owner that lets the
 * view go lets the hold go with it (`letGoOf`), at once: a hold left for the
 * collector stays in the cache, pinning its segment, for as long as the
 * collector waits. The collector is only the fallback for an owner that
 * drops the view without saying so.
 */

/** @type {WeakMap<Uint8Array, import('../../cache/scratch.js').Held>} */
const heldOf = new WeakMap();

/**
 * A hold's bytes as a view its owner lets go of with `letGoOf`.
 *
 * @param {import('../../cache/scratch.js').Held} held @returns {Uint8Array}
 */
export function ownedBytes(held){
    heldOf.set(held.bytes, held);
    held.until(held.bytes);
    return held.bytes;
}

/**
 * The hold `bytes` lie in let go of, its owner done with them; nothing for
 * bytes of no hold (`ownedBytes`).
 *
 * @param {Uint8Array | null | undefined} bytes
 */
export function letGoOf(bytes){
    const held = bytes ? heldOf.get(bytes) : undefined;
    if (held !== undefined)
    {
        heldOf.delete(/** @type {Uint8Array} */ (bytes));
        held.release();
    }
}
