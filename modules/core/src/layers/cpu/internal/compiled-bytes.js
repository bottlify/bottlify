/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openAccount, openCharge } from '@bottlify/cellar';

/** @typedef {ReturnType<typeof createCompiledBytes>} CompiledBytes */

/** So many looks a process held back makes before it reads anew what the others have. */
const LOOKS = 64;

/**
 * compiled-bytes - the wasm the engine was given to compile and has not collected, counted for all
 * executors and processes of the run at once: the room it has for machine code is the browser
 * process's, which they share (cork's `codeRoom`).
 *
 * @param {import('../../cache/account.js').RunAccounts} budget  the run's (`memoryBudget`)
 * @param {number} [holder]  the process's number in it; the run's own without one
 */
export function createCompiledBytes(budget, holder){
    const account = openAccount(budget.code, { holder });
    const own = openCharge(account, 'wasm');
    let used = account.figures().used;
    let over = false;
    let wanted = 1;
    /** What decides, and the bytes there is room for, as the last look was told them.
     * @type {{ room: (used: number, room: number) => number } | null} */
    let decides = null;
    let most = Infinity;
    /** What this process had as the run's was last read, and the looks since: a reading is a whole
     * report, which a look makes none of while nothing is compiled. */
    let seen = -1;
    let looks = 0;
    const tell = ()=>{
        wanted = decides?.room(Math.ceil(used / 1024),
            Number.isFinite(most) ? Math.ceil(most / 1024) : 0) ?? 1;
    };
    return {
        /** @param {number} bytes */
        take(bytes){
            if (!over)
            {
                own.take(bytes);
                used += bytes;
                // A load publishes for seconds between two frames' looks.
                tell();
            }
        },
        /** Told by the collector, which may come to it after the end. @param {number} bytes */
        give(bytes){
            if (!over)
            {
                own.give(bytes);
                used -= bytes;
            }
        },
        /** All of the run's, the others' as they were at the last `look`. */
        used: ()=>used,
        /** How many times as hot as usual code is to be before it is translated, as of then. */
        wanted: ()=>wanted,
        /**
         * Looks at what the whole run has, and tells it to what decides.
         * @param {{ room: (used: number, room: number) => number }} hotStarts
         * @param {number} room  the bytes there is room for
         */
        look(hotStarts, room){
            const mine = account.heldBy('wasm');
            // Held back, it may be another process that lets go.
            if (mine !== seen || wanted > 1 && ++looks >= LOOKS)
            {
                used = account.figures().used;
                seen = mine;
                looks = 0;
            }
            decides = hotStarts;
            most = room;
            tell();
        },
        /** The executor goes, and its modules with it. */
        end(){
            over || own.give(own.held());
            over = true;
        },
    };
}
