/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openAccount, openCharge } from '@bottlify/cellar';

/** @typedef {ReturnType<typeof createCompiledBytes>} CompiledBytes */

/** So many looks a process held back makes before it reads anew what the others have. */
const LOOKS = 64;
/** An executor's work in a step of the reckoning, in milliseconds (`workMs` of cork): a module is
 * warm after twenty-five of them, and The Sims 2 on a Mac took three times as long. */
const STEP_MS = 8000;

/**
 * compiled-bytes - the machine code the engine has of the wasm it was given and has not collected,
 * reckoned for all executors and processes of the run at once: the room it has for it is the
 * browser process's, which they share (cork's `codeRoom`).
 *
 * @param {import('../../cache/account.js').RunAccounts} budget  the run's (`memoryBudget`)
 * @param {number | undefined} holder  the process's number in it; the run's own without one
 * @param {ReturnType<typeof import('./code-reckoning.js').createCodeReckoning>} reckoning  the
 *     executor's
 */
export function createCompiledBytes(budget, holder, reckoning){
    const opened = openAccount(budget.code, { holder });
    /** What leads to the run's memory; null once the executor is gone. Who tells of a module's
     * collection keeps this object for as long as the engine has the module, and would the memory.
     * @type {{ account: typeof opened, own: ReturnType<typeof openCharge>,
     *     reckoning: typeof reckoning } | null} */
    let run = { account: opened, own: openCharge(opened, 'machine'), reckoning };
    let used = opened.figures().used;
    let wanted = 1;
    /** What decides, and the bytes there is room for, as the last look was told them.
     * @type {{ room: (used: number, room: number) => number } | null} */
    let decides = null;
    let most = Infinity;
    /** What this process had as the run's was last read, and the looks since: a reading is a whole
     * report, which a look makes none of while nothing is compiled. */
    let seen = -1;
    let looks = 0;
    let step = 0;
    /** The executor's part as it is now: more of it is made, or warm, or some is gone.
     * @param {NonNullable<typeof run>} of */
    const reckon = ({ own, reckoning: made })=>{
        const more = made.held(step) * 1024 - own.held();
        more > 0 ? own.take(more) : more < 0 && own.give(-more);
        used += more;
    };
    const tell = ()=>{
        wanted = decides?.room(Math.ceil(used / 1024),
            Number.isFinite(most) ? Math.ceil(most / 1024) : 0) ?? 1;
    };
    return {
        /** A module was made: what it is to be given back with.
         * @param {number} bytes  of wasm @param {number} workMs  the executor's work till then */
        take(bytes, workMs){
            if (run === null)
            {
                return 0;
            }
            step = Math.max(step, Math.floor(workMs / STEP_MS));
            const born = run.reckoning.made(bytes, step);
            reckon(run);
            // A load publishes for seconds between two frames' looks.
            tell();
            return born;
        },
        /** Told by the collector, which may come to it after the end.
         * @param {number} bytes @param {number} born  as `take` answered */
        give(bytes, born){
            if (run !== null)
            {
                run.reckoning.gone(bytes, born);
                reckon(run);
            }
        },
        /** All of the run's, the others' as they were at the last `look`. */
        used: ()=>used,
        /** How many times as hot as usual code is to be before it is translated, as of then. */
        wanted: ()=>wanted,
        /**
         * Looks at what the whole run has, and tells it to what decides.
         * @param {{ room: (used: number, room: number) => number }} hotStarts
         * @param {number} room  the bytes there is room for @param {number} workMs
         */
        look(hotStarts, room, workMs){
            if (run === null)
            {
                return;
            }
            const now = Math.floor(workMs / STEP_MS);
            if (now > step)
            {
                step = now;
                reckon(run);
            }
            const mine = run.account.heldBy('machine');
            // Held back, it may be another process that lets go.
            if (mine !== seen || wanted > 1 && ++looks >= LOOKS)
            {
                used = run.account.figures().used;
                seen = mine;
                looks = 0;
            }
            decides = hotStarts;
            most = room;
            tell();
        },
        /** The executor goes, and its modules with it. */
        end(){
            run?.own.give(run.own.held());
            run = null;
            decides = null;
        },
    };
}
