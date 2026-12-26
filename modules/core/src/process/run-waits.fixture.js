/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const SETTLED = Promise.resolve();

/**
 * The look for a call's answer as the run loop has it (`controller.js`), apart from the loop: how
 * many microtasks it took. Its answer's own microtask is the loop's last await.
 *
 * @param {ReturnType<typeof import('./run-waits.js').lookingForAnswer>} looking
 * @param {{ awaitingHost?: boolean }} thread
 */
export async function answered(looking, thread){
    let ticks = 0;
    while (looking(thread, ticks))
    {
        ticks++;
        await SETTLED;
    }
    return ticks;
}
