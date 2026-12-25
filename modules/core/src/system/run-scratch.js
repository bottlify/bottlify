/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a module keeps for every run of a thread (a reader made once, a view of the memory it
 * read last) lets go of a run's memory here, once the run is over: a page's thread plays one
 * program after another, as the graphics worker with its canvas does, and would hold the last
 * one's memory through each.
 */

/** @type {(() => void)[]} */
const letGo = [];

/**
 * Has `forget` called at each run's end on this thread. Called between turns, never inside a
 * walk; another run's scratch goes too, and is made again as it is next used.
 *
 * @param {() => void} forget
 */
export function atRunsEnd(forget){
    letGo.push(forget);
}

/** A run of this thread is over: its app is disposed of, or the graphics worker has left it. */
export function runOver(){
    for (const forget of letGo)
    {
        forget();
    }
}
