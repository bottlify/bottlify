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
 * Of a storage, kept for the next draws of it once nothing reads it, `buffer` null then. `place`
 * is where the last run that reads it ends in `ring`, not known while `now`, the run being made;
 * `letGo` is its frames', and `then` is done once nothing reads it.
 *
 * @typedef {{ base: number, length: number, place: number, now: boolean, ring: Ring | null,
 *     buffer: Storage | null, letGo: (() => void) | null, then: (() => void)[] }} Use
 */

/**
 * @param {(address: number, length: number) =>
 *     { missing: number, letGo: () => void } | null} keep  keeps a range's frames where they lie
 * @param {(ms: number) => void} [waited]  how long each wait was
 * @param {import('./breaches.js').Breaches | null} [breaches]
 */
export function createDrawPlaces(keep, waited = ()=>{}, breaches = null){
    /** By the storage's address, those read no more with them. @type {Map<number, Use>} */
    const known = new Map();
    /** Those read still. @type {Use[]} */
    const uses = [];
    /** Those of the run being made. @type {Use[]} */
    const now = [];
    /** @param {number} at  in `uses` */
    const over = at=>{
        const use = uses[at];
        const last = /** @type {Use} */ (uses.pop());
        if (last !== use)
        {
            uses[at] = last;
        }
        const buffer = /** @type {Storage} */ (use.buffer);
        use.buffer = null;
        use.letGo?.();
        use.letGo = null;
        // It may be on another by now, which is read too.
        buffer.readInPlace?.(known.get(buffer.base)?.buffer === buffer);
        for (let k = 0; k < use.then.length; k++)
        {
            use.then[k]();
        }
        use.then.length = 0;
    };
    /** @param {number} base @param {number} length @returns {Use} */
    const made = (base, length)=>{
        const use = { base, length, place: 0, now: false, ring: null, buffer: null, letGo: null,
            then: [] }; // cold: once a storage.
        known.set(base, use);
        return use;
    };
    /** @param {number} base */
    const unread = base=>{
        const use = known.get(base);
        return use !== undefined && use.buffer !== null
            && (use.now || use.ring?.passed(use.place) === false);
    };
    const places = {
        /**
         * A draw of the run being made reads the storage a buffer is on. False where its frames
         * cannot be kept: its bytes are to be lent.
         *
         * @param {Storage} buffer
         */
        reads(buffer){
            const { base, length } = buffer;
            const use = known.get(base) ?? made(base, length);
            if (use.now)
            {
                return true;
            }
            if (breaches?.keeps(buffer) === false)
            {
                return false;
            }
            if (use.buffer === null)
            {
                const kept = keep(base, length);
                if (kept === null || kept.missing > 0)
                {
                    kept?.letGo();
                    return false;
                }
                use.length = length;
                use.letGo = kept.letGo;
                use.buffer = buffer;
                uses.push(use);
                buffer.readInPlace?.(true);
            }
            use.now = true;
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
                now[k].now = false;
            }
            now.length = 0;
        },
        /** A range told of for the run being made.
         * @param {number} address @param {number} length */
        told(address, length){
            for (let k = breaches === null ? -1 : now.length - 1; k >= 0; k--)
            {
                const { base, length: whole, buffer } = now[k];
                if (address >= base && address < base + whole)
                {
                    breaches?.told(/** @type {Storage} */ (buffer), base, address, length);
                    return;
                }
            }
        },
        /** What the worker is past by now is anybody's. */
        look(){
            breaches?.look(unread);
            for (let at = uses.length - 1; at >= 0; at--)
            {
                const use = uses[at];
                if (!use.now && /** @type {Ring} */ (use.ring).passed(use.place))
                {
                    over(at);
                }
            }
        },
        /**
         * `then` once nothing reads the storage that begins at `base`; at once where none does.
         *
         * @param {number} base @param {() => void} then
         */
        whenRead(base, then){
            places.look();
            const use = known.get(base);
            use === undefined || use.buffer === null ? then() : use.then.push(then);
        },
        /**
         * Before a range is written: waits for the worker where a run told of reads it. One being
         * made reads it after what is written now, as the device plays it.
         *
         * @param {number} address @param {number} length
         */
        beforeWrite(address, length){
            for (let at = 0; at < uses.length; at++)
            {
                const { base, length: its, now: making, ring, place } = uses[at];
                if (!making && base < address + length && base + its > address
                    && ring?.passed(place) === false)
                {
                    const began = performance.now();
                    ring.waitFor(place);
                    waited(performance.now() - began);
                }
            }
            places.look();
        },
        /** Before the device writes where it will: after every run told of. */
        beforeAny(){
            uses.length > 0 && places.beforeWrite(0, Infinity);
        },
        /** A ring is over, the worker past it all, and its words go. @param {Ring} by */
        close(by){
            for (let at = uses.length - 1; at >= 0; at--)
            {
                if (uses[at].ring === by && !uses[at].now)
                {
                    over(at);
                }
            }
        },
        /** How many storages are read still. */
        size: ()=>uses.length,
    };
    return places;
}
/** @typedef {{ passed: (place: number) => boolean, waitFor: (place: number) => void }} Ring */
/** @typedef {ReturnType<typeof createDrawPlaces>} DrawPlaces */
