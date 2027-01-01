/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The buffers a pump walks, in the order they came. They come and go by the hundred a second, which
 * a `Set` makes its table anew for; this keeps its one list. A buffer says where it is in it
 * (`walkedAt`, -1 for nowhere), so it is in one walk alone.
 */
export function createWalk(){
    /** @type {any[]} */
    const list = [];
    let end = 0;
    let size = 0;
    return {
        get size(){
            return size;
        },
        /** @param {any} buffer */
        add(buffer){
            if (buffer.walkedAt < 0)
            {
                buffer.walkedAt = end;
                list[end++] = buffer;
                size++;
            }
        },
        /** @param {any} buffer */
        delete(buffer){
            if (buffer.walkedAt >= 0)
            {
                list[buffer.walkedAt] = null;
                buffer.walkedAt = -1;
                size--;
            }
        },
        /** Each in turn, those that come meanwhile too, and not one that went.
         * @param {(buffer: any) => void} each */
        forEach(each){
            for (let at = 0; at < end; at++)
            {
                if (list[at] !== null)
                {
                    each(list[at]);
                }
            }
        },
        /** Closes up the places of those that went: between two walks. */
        close(){
            if (size === end)
            {
                return;
            }
            let to = 0;
            for (let at = 0; at < end; at++)
            {
                const buffer = list[at];
                if (buffer !== null)
                {
                    buffer.walkedAt = to;
                    list[to++] = buffer;
                }
            }
            // No buffer that went is kept by its old place.
            list.fill(null, to, end);
            end = to;
        },
    };
}

/** @typedef {ReturnType<typeof createWalk>} Walk */
