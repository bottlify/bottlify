/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a process's executors work together or take turns: counted as each slice begins, of a
 * process with more than one. A thread that moved has its code translated and its caches filled
 * on the executor it left; a slice begun where nothing else runs, after one that ran on another
 * executor, is work handed over, and the time between the two nobody ran.
 */

/** In `cells`: when the last slice ended, and the ms between slices handed over. */
const [ENDED, BETWEEN] = [0, 1];

/** @param {Float64Array} wallMs  the wall as last read */
export function createHandovers(wallMs){
    const cells = new Float64Array(2);
    /** Where the last slice began; -1 before the first. */
    let last = -1;
    let moved = 0;
    let movedAlone = 0;
    let handed = 0;
    return {
        /**
         * A slice of `thread` begins on `index`, as the wall was read.
         *
         * @param {{ lastOn: number }} thread @param {number} index
         * @param {number} running  slices under way on the others
         * @param {number} ready  threads that are, this one too
         */
        begins(thread, index, running, ready){
            if (thread.lastOn !== index)
            {
                if (thread.lastOn >= 0)
                {
                    moved++;
                    movedAlone += running === 0 && ready <= 1 ? 1 : 0;
                }
                thread.lastOn = index;
            }
            if (running === 0 && last >= 0 && last !== index)
            {
                handed++;
                cells[BETWEEN] += wallMs[0] - cells[ENDED];
            }
            last = index;
        },
        /** One ended, as the wall was read. */
        ends(){
            cells[ENDED] = wallMs[0];
        },
        diagnostics: ()=>({ moved, movedAlone, handed, handedMs: cells[BETWEEN] }),
    };
}
