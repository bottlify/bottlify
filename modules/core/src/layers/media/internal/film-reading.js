/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One reading of a film's file, for its picture or its sound. The decoder asks for
 * bytes inside a call and cannot wait there: where they may be missing - blocks of
 * a bundle fetched on this very thread - the next stretch is looked for before
 * each call and fetched while the film plays on what it has.
 */

/**
 * A film's file, open while its clip is. `read` answers how many bytes, fewer at the
 * end alone, or throws a miss. `missing` names the blocks of a stretch not here; it
 * and `fetch` are left out where a read fetches what it lacks itself. `lost` says why
 * a film ends early.
 * @typedef {{ size: number, read: (offset: number, into: Uint8Array) => number,
 *     missing?: (offset: number, length: number) => any[] | null,
 *     fetch?: (blocks: any[]) => Promise<unknown>, lost?: (error: unknown) => void,
 *     close: () => void }} FilmFile
 */

/** How far ahead of a place being read the bytes are fetched. */
export const AHEAD = 1 << 20;
/** How little of that may be left before the film stands still for them. */
const NEAR = AHEAD / 4;

/**
 * The places one reading is followed at. An AVI with its sound laid behind its
 * picture is read at two by turns, whichever of them is wanted; a jump to an
 * index leaves one more.
 */
const PLACES = 4;

/** How far back a read may go and be the same place: past what FFmpeg looks at twice. */
const BEHIND = 1 << 16;

/** How often one place of a film may be missing again after it was fetched. */
const TRIES = 4;

/**
 * Whether to fetch on: a cache too small to keep what a film is opened from, or
 * decoded again from, lets go of each block for the next, and would for ever.
 */
export function patience(){
    /** @type {Map<number, number>} */
    const met = new Map();
    return (/** @type {number} */ at)=>{
        const times = (met.get(at) ?? 0) + 1;
        met.set(at, times);
        if (times > TRIES)
        {
            throw new Error(`media: the film's bytes at ${at} do not stay in the run's cache`);
        }
    };
}

/** @param {any} error */
export const isMiss = error=>error?.code === 'BLOCK_MISS';

/** @param {FilmFile} file */
export function createReading(file){
    /**
     * Least recently read first; bytes up to `seen` were found here, more on their way
     * while `coming`. @type {{ at: number, seen: number, coming: boolean }[]} */
    const places = [];
    const reading = {
        file,

        /** What the last read threw, which the decoder was told as a failure. @type {any} */
        failed: null,
        /** Where in the file that was. */
        failedAt: 0,

        /**
         * What the decoder calls. A throw through it would leave its state
         * half changed, so it is kept for whoever called the decoder.
         *
         * @param {number} offset @param {Uint8Array} into
         */
        read(offset, into){
            try
            {
                const count = file.read(offset, into);
                const end = offset + count;
                let place = null;
                for (const one of places)
                {
                    if (offset >= one.at - BEHIND && offset <= one.at + AHEAD
                        && (!place || Math.abs(offset - one.at) < Math.abs(offset - place.at)))
                    {
                        place = one;
                    }
                }
                if (place)
                {
                    places.splice(places.indexOf(place), 1);
                }
                place ??= { at: end, seen: end, coming: false };
                place.at = end;
                places.push(place);
                if (places.length > PLACES)
                {
                    places.shift();
                }
                return count;
            }
            catch (e){
                if (reading.failed === null)
                {
                    reading.failed = e;
                    reading.failedAt = offset;
                }
                return -1;
            }
        },

        /** `failed`, taken. */
        failure(){
            const error = reading.failed;
            reading.failed = null;
            return error;
        },

        /**
         * Fetches what is missing ahead, and says whether the film stands still
         * for it. A stretch is asked for once: a cache too small to keep it
         * must not hold the film for ever, and one that would not come is met
         * again where it is read, which says so.
         */
        short(){
            const { missing, fetch, size } = file;
            for (const place of missing && fetch ? places : [])
            {
                if (!place.coming && place.at + AHEAD * 3 / 4 > place.seen && place.seen < size)
                {
                    // Half of it first where the film stands still for it.
                    const length = place.at + NEAR > place.seen ? AHEAD / 2 : AHEAD;
                    const end = place.at + length;
                    const blocks = missing?.(place.at, length);
                    if (blocks)
                    {
                        place.coming = true;
                        const come = ()=>{
                            place.coming = false;
                            place.seen = Math.max(place.seen, end);
                        };
                        fetch?.(blocks).then(come, come);
                    }
                    else
                    {
                        place.seen = end;
                    }
                }
            }
            return places.some(({ at, seen, coming })=>coming && at + NEAR > seen);
        },
    };
    return reading;
}
