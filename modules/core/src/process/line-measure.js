/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How many of the last requests the line is told by. */
const REQUESTS_KEPT = 8;
/** The least a request brings for its speed to be the line's, not its first packet's. */
const SPEED_BYTES = 256 << 10;

/**
 * How one request went: until its first byte came, and until its last. A source that does not
 * say when bytes come (`FetchWatch.arrived`) has `firstMs` as long as the whole.
 *
 * @typedef {{ bytes: number, firstMs: number, wholeMs: number }} RequestTimes
 */

/**
 * The line a bundle comes by, as its last requests found it. Its round trip is the shortest
 * wait for a first byte: taken from whole requests, four megabytes over a near line of
 * 200 Mbit looked like a server a continent away.
 */
export function createLineMeasure(){
    /** @type {RequestTimes[]} */
    const last = [];
    return {
        /** @param {RequestTimes} times */
        tell(times){
            last.push(times);
            if (last.length > REQUESTS_KEPT)
            {
                last.shift();
            }
        },
        /** In ms; 0 before any request. */
        roundTrip: ()=>(last.length === 0 ? 0 : Math.min(...last.map(one=>one.firstMs))),
        /**
         * What the line carries in one round trip, in bytes: as much must be on its way for it
         * not to stand empty. By the fastest request, one that had the line most to itself.
         */
        carried(){
            return Math.round(this.speed() * this.roundTrip());
        },
        /** Bytes a ms, 0 before a request that tells. */
        speed: ()=>Math.max(0, ...last.filter(one=>one.bytes >= SPEED_BYTES)
            .map(one=>one.bytes / Math.max(1, one.wholeMs - one.firstMs))),
    };
}
