/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The vertices between glBegin and glEnd, written as they come into the canonical layout
 * (`gpu-layout.js`) in room held in the run's cache, which the draw sends as it is: a
 * program that draws by calls makes hundreds a frame, and an object each was garbage.
 */

import { CANONICAL_STRIDE } from './gpu-layout.js';

const FLOATS = CANONICAL_STRIDE / 4;
/** The texture coordinates a vertex of the layout has. */
const UNITS = 8;
/** The vertices the first piece takes, and the most kept room for between primitives. */
const FIRST = 64;
const KEPT = 4096;

/**
 * @param {(length: number) => import('../../cache/scratch.js').Held} hold
 */
export function createImmediate(hold){
    /** Each as long as all before it: a longer primitive takes one more, and copies nothing.
     * @type {import('../../cache/scratch.js').Held[]} */
    const held = [];
    /** @type {Float32Array[]} */
    const floats = [];
    /** @type {Uint8Array[]} */
    const pieces = [];
    let room = 0;
    let count = 0;
    /** The piece being written, and the vertices before it. */
    let piece = 0;
    let before = 0;

    const more = ()=>{
        const vertices = Math.max(FIRST, room);
        const next = hold(vertices * CANONICAL_STRIDE);
        const at = held.push(next) - 1;
        next.renewed = ()=>{
            pieces[at] = next.bytes;
            floats[at] = new Float32Array(next.bytes.buffer, next.bytes.byteOffset,
                vertices * FLOATS);
        };
        next.renewed(next.bytes.buffer);
        room += vertices;
    };
    const release = ()=>{
        held.splice(0).forEach(one=>one.release());
        pieces.length = floats.length = 0;
        room = count = piece = before = 0;
    };

    return {
        get count(){
            return count;
        },
        /** The vertices' bytes, one after another, and whatever the last holds past them. */
        pieces,
        begin(){
            count = piece = before = 0;
        },
        /**
         * Lists all: a fraction handed over by itself is made on the heap.
         *
         * @param {ArrayLike<number>} position @param {ArrayLike<number>} color
         * @param {ArrayLike<number>} secondary
         * @param {ArrayLike<number>} normal @param {ArrayLike<number>} fogCoord  its one value
         * @param {readonly ArrayLike<number>[]} texCoords  of every unit
         */
        vertex(position, color, secondary, normal, fogCoord, texCoords){
            if (count === room)
            {
                more();
            }
            if (count - before === floats[piece].length / FLOATS)
            {
                before = count;
                piece++;
            }
            const into = floats[piece];
            const at = (count++ - before) * FLOATS;
            for (let k = 0; k < 4; k++)
            {
                into[at + k] = position[k];
                into[at + 4 + k] = color[k];
                into[at + 8 + k] = secondary[k];
            }
            into[at + 12] = normal[0];
            into[at + 13] = normal[1];
            into[at + 14] = normal[2];
            into[at + 15] = fogCoord[0];
            for (let unit = 0; unit < UNITS; unit++)
            {
                const coords = texCoords[unit];
                const to = at + 16 + unit * 4;
                into[to] = coords[0];
                into[to + 1] = coords[1];
                into[to + 2] = coords[2];
                into[to + 3] = coords[3];
            }
        },
        /** The primitive is drawn: a room made for a very long one goes. */
        end(){
            count = piece = before = 0;
            if (room > KEPT)
            {
                release();
            }
        },
        release,
    };
}
