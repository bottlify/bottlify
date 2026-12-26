/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture level's own bytes - RGBA `texels`, a sized level's `data`, kept
 * S3TC blocks (`compressed`), each the only copy - handed to the texel store
 * while nothing needs them (`../internal/spill.js`): by the device path before a draw uploads
 * them (`gpu.js` `spill`), by the processor path while no draw samples them
 * (`processor-levels.js`). An upload reads them in place (`readLevel`). Bytes made or read
 * elsewhere (a sized level's RGBA, a view's) are not the level's own.
 */

import { createSpill } from '../internal/spill.js';
import { LEVEL_SLOTS, replaceBytes } from './objects.js';

/** @typedef {'texels' | 'compressed' | 'data'} Property  a kind of a level's bytes */

/** @param {Property} property */
const kindOf = property=>(property === 'compressed'
    ? { slot: LEVEL_SLOTS[property],
        bytesOf: (/** @type {any} */ value)=>(value?.bytes instanceof Uint8Array ? value.bytes
            : null),
        made: (/** @type {Uint8Array} */ bytes, /** @type {number} */ format)=>({ format, bytes }),
        formatOf: (/** @type {any} */ value)=>value.format }
    : { slot: LEVEL_SLOTS[property],
        bytesOf: (/** @type {any} */ value)=>(value instanceof Uint8Array ? value : null),
        made: (/** @type {Uint8Array} */ bytes)=>bytes });

/**
 * @param {{ store: import('../internal/texel-store.js').TexelStore,
 *     kinds: readonly Property[],
 *     holds?: (name: string, length: number) => import('../../cache/scratch.js').Held,
 *     lose?: (detail: string) => void }} options  `createSpill`'s
 */
export function createLevelSpill({ store, kinds, holds, lose }){
    const { readIn, figures, ...spill } = createSpill({ store, holds, lose, room: 'gl/level',
        what: 'a level', kinds: kinds.map(kindOf) });
    const blocks = spill.kinds[kinds.indexOf('compressed')];
    return {
        ...spill,
        readLevel: readIn,

        /**
         * A level's bytes of one kind replaced by `value`, those it had let go
         * of now: from the store where they wait (its accessor's set), their
         * hold where they were the level's own (`held-bytes.js`).
         *
         * @param {import('./objects.js').TextureLevel} image
         * @param {Property} property @param {any} value
         */
        replace(image, property, value){
            replaceBytes(image, property, value);
        },

        figures(){
            const { handed, ...counts } = figures();
            return { levels: handed, blockBytes: blocks?.handed ?? 0, ...counts };
        },
    };
}
