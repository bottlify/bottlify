/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How long nothing more comes before it is kept: writing it out is no part of a busy frame. */
const QUIET_MS = 2500;
/** And how long the first of it waits at most: a page is closed when it is closed. */
const KEPT_IN_MS = 10_000;

/**
 * kept-later - what a run gathers for the next one, kept once the gathering is over for now.
 *
 * @param {() => void} keep @param {() => number} [now]
 */
export function keptLater(keep, now = ()=>performance.now()){
    let cameAt = 0, firstAt = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let later = null;
    const wait = ()=>{
        // cold: once in two and a half seconds
        later = setTimeout(()=>{
            later = null;
            if (now() - cameAt < QUIET_MS && now() - firstAt + QUIET_MS <= KEPT_IN_MS)
            {
                wait();
                return;
            }
            keep();
        }, QUIET_MS);
        /** @type {any} */ (later).unref?.();
    };
    // cold: once a run
    return {
        /** More came. */
        came(){
            cameAt = now();
            if (later === null)
            {
                firstAt = cameAt;
                wait();
            }
        },
        /** Nothing is kept from here on. */
        end(){
            later !== null && clearTimeout(later);
            later = null;
        },
    };
}
