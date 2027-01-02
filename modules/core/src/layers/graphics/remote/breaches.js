/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs that write over what a draw still to be made reads, though they promised not to: under
 * NOOVERWRITE, or outside every lock. Nothing holds such bytes, so one of some ranges is marked as
 * it is told of, and the mark compared while the range is not read. A buffer whose bytes changed is
 * said aloud and believed no more: what draws read of it is lent from then on.
 */

/** One range of so many is marked. */
const EACH = 64;
/** And of a long one its first bytes. */
const MARKED = 4096;
const SEED = 0x811c9dc5;

/** FNV-1a over a run of bytes, on from the one before. @param {number} mark @param {number} _done
 * @param {Uint8Array} bytes */
const marked = (mark, _done, bytes)=>{
    for (let at = 0; at < bytes.length; at++)
    {
        mark = Math.imul(mark ^ bytes[at], 0x01000193);
    }
    return mark;
};

/**
 * @param {import('../../../system/port.js').Port} guest
 * @param {(detail: string) => void} broken  told each buffer once
 * @param {number} [each]
 */
export function createBreaches(guest, broken, each = EACH){
    /** @type {WeakSet<object>} */
    const unkept = new WeakSet();
    /** @type {{ of: object, base: number, address: number, length: number, mark: number }[]} */
    const kept = [];
    let told = 0;
    /** @param {number} address @param {number} length */
    const markOf = (address, length)=>guest.foldBytes(address, length, marked, SEED);
    return {
        /** Whether a buffer's program keeps its promises, as far as is known. @param {object} of */
        keeps: of=>!unkept.has(of),
        /**
         * A range of a buffer's storage a draw reads, told of now.
         *
         * @param {object} of @param {number} base  the storage's
         * @param {number} address @param {number} length
         */
        told(of, base, address, length){
            if (++told % each === 0)
            {
                const first = Math.min(length, MARKED);
                // cold: one range of so many.
                kept.push({ of, base, address, length: first, mark: markOf(address, first) });
            }
        },
        /** Compares what is not read yet. @param {(base: number) => boolean} unread  whether a
         *     storage may be read still */
        look(unread){
            for (let at = kept.length - 1; at >= 0; at--)
            {
                const { of, base, address, length, mark } = kept[at];
                if (!unread(base))
                {
                    // Anybody's by now.
                }
                else if (markOf(address, length) === mark)
                {
                    continue;
                }
                // Asked again: read since, another thread may have written it as it should.
                else if (unread(base) && !unkept.has(of))
                {
                    unkept.add(of);
                    broken(`bytes ${address - base} to ${address - base + length} of a dynamic`
                        + ' buffer were written before a draw made earlier had read them, with no'
                        + ' lock that may: what draws read of it is copied from here on');
                }
                const last = /** @type {typeof kept[number]} */ (kept.pop());
                if (at < kept.length)
                {
                    kept[at] = last;
                }
            }
        },
    };
}
/** @typedef {ReturnType<typeof createBreaches>} Breaches */
