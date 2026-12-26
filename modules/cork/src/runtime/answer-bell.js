/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * answer-bell - how a worker wakes the engine's thread after it posted an answer: a thread asleep
 * on its doorbell hears no message. Cellar's bell, whose layout is its own, and beside it the
 * host's count of the answers posted (`doorbell` in the settings).
 */

import { openDoorbell } from '@bottlify/cellar';

const noBell = ()=>{};

/** @param {any} given  the setting, or none @returns {() => void} */
export const answerBell = given=>(given ? bellOf(given) : noBell);

/** @param {any} given */
function bellOf(given){
    const posted = new Int32Array(given.posted.buffer), at = given.posted.index;
    const bell = openDoorbell(given.bell);
    return ()=>{
        Atomics.add(posted, at, 1);
        bell.ring();
    };
}
