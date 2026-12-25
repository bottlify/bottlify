/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes that lie in memory held in the run's cache (`cache/scratch.js` Held)
 * and are owned by whoever has the view - a texture level's texels or blocks,
 * handed from the level to the texel store and back. The owner that lets the
 * view go lets the hold go with it (`letGoOf`), at once. Nothing else does: a
 * hold keeps its bytes, so the collector never finds the view unused.
 */

/** @type {WeakMap<Uint8Array, import('../../cache/scratch.js').Held>} */
const heldOf = new WeakMap();

/**
 * A hold's bytes as a view its owner lets go of with `letGoOf`.
 *
 * @param {import('../../cache/scratch.js').Held} held @returns {Uint8Array}
 */
export function ownedBytes(held){
    held.renewed = findAgain;
    findAgain.call(held);
    return held.bytes;
}

/** The hold's bytes lie on another buffer: they are found by their new view. One for all holds,
 * called as the hold's own. @this {import('../../cache/scratch.js').Held} */
function findAgain(){
    heldOf.set(this.bytes, this);
}

/**
 * What an owner keeps of bytes it was handed: their hold, where they lie in one, and no view,
 * which would keep the buffer the run's memory had when it was made. `lying` reads it.
 *
 * @param {any} bytes @returns {any}
 */
export const keptOf = bytes=>heldOf.get(bytes) ?? bytes;

/** The bytes of what `keptOf` answered, where they lie now. @param {any} kept @returns {any} */
export const lying = kept=>(kept === null || kept === undefined || kept instanceof Uint8Array
    ? kept : kept.bytes);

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
