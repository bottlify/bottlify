/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The storages of dynamic buffers that draws of a program's ring read where they lie, each till the
 * graphics worker is past the last run that reads it (`roadmap/ring-read-in-place.md`): nothing of
 * them is lent, so what keeps their bytes is that nobody writes over them before. Their frames are
 * kept where they are meanwhile. One storage at a time by its address, as its buffer is on it.
 */

/** @typedef {{ base: number, length: number, readInPlace?: (read: boolean) => void }} Storage
 *     a buffer, and who is told whether the storage it is on is read still */
/**
 * @typedef {Object} Use
 * @property {number} length
 * @property {number | null} place  null while its run is being made
 * @property {Ring | null} ring  whose place it is
 * @property {Storage} buffer
 * @property {(() => void) | null} letGo  of its frames
 * @property {(() => void)[]} then  once nothing reads it
 */

/**
 * @param {(address: number, length: number) =>
 *     { missing: number, letGo: () => void } | null} keep  keeps a range's frames where they lie
 * @param {(ms: number) => void} [waited]  how long each wait was
 */
export function createDrawPlaces(keep, waited = ()=>{}){
    /** By the storage's address. @type {Map<number, Use>} */
    const uses = new Map();
    /** Those of the run being made. @type {Use[]} */
    const now = [];
    /** @param {number} base @param {Use} use */
    const over = (base, use)=>{
        uses.delete(base);
        use.letGo?.();
        // It may be on another by now, which is read too.
        use.buffer.readInPlace?.(uses.has(use.buffer.base));
        for (let k = 0; k < use.then.length; k++)
        {
            use.then[k]();
        }
    };
    const places = {
        /**
         * A draw of the run being made reads the storage a buffer is on. False where its frames
         * cannot be kept, or no ring is read there: its bytes are to be lent.
         *
         * @param {Storage} buffer
         */
        reads(buffer){
            const { base, length } = buffer;
            let use = uses.get(base);
            if (use !== undefined && use.place === null)
            {
                return true;
            }
            if (use === undefined)
            {
                const kept = keep(base, length);
                if (kept === null || kept.missing > 0)
                {
                    kept?.letGo();
                    return false;
                }
                use = { length, place: null, ring: null, buffer, letGo: kept.letGo, then: [] };
                uses.set(base, use);
                buffer.readInPlace?.(true);
            }
            use.place = null;
            now.push(use);
            return true;
        },
        /** The run was told of: it ends at `place` of the ring. @param {Ring} by
         * @param {number} place */
        ended(by, place){
            for (let k = 0; k < now.length; k++)
            {
                now[k].place = place;
                now[k].ring = by;
            }
            now.length = 0;
        },
        /** What the worker is past by now is anybody's. */
        look(){
            // cold: once a take, over the storages a frame or two drew from.
            for (const [base, use] of uses)
            {
                use.place !== null && use.ring?.passed(use.place) && over(base, use);
            }
        },
        /**
         * `then` once nothing reads the storage that begins at `base`; at once where none does.
         *
         * @param {number} base @param {() => void} then
         */
        whenRead(base, then){
            places.look();
            const use = uses.get(base);
            use === undefined ? then() : use.then.push(then);
        },
        /**
         * Before a range is written: waits for the worker where a run told of reads it. One being
         * made reads it after what is written now, as the device plays it.
         *
         * @param {number} address @param {number} length
         */
        beforeWrite(address, length){
            for (const [base, use] of uses)
            {
                if (base < address + length && base + use.length > address && use.place !== null
                    && use.ring?.passed(use.place) === false)
                {
                    const began = performance.now();
                    use.ring.waitFor(use.place);
                    waited(performance.now() - began);
                }
            }
            places.look();
        },
        /** How many storages are read still. */
        size: ()=>uses.size,
        /** Before the device writes where it will: after every run told of. */
        beforeAny(){
            uses.size > 0 && places.beforeWrite(0, Infinity);
        },
        /** A ring is over, the worker past it all, and its words go. @param {Ring} by */
        close(by){
            for (const [base, use] of uses)
            {
                use.ring === by && over(base, use);
            }
        },
    };
    return places;
}
/** @typedef {{ passed: (place: number) => boolean, waitFor: (place: number) => void }} Ring */
/** @typedef {ReturnType<typeof createDrawPlaces>} DrawPlaces */
