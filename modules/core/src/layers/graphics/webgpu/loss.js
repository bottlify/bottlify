/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const done = ()=>{};

/** One loss per device. Drop the whole list before notifying even the first listener. */
export function deviceLoss(){
    /** @type {Set<() => void> | null} */
    let pending = null;
    let lost = false;
    return {
        /** @param {() => void} watcher */
        watch(watcher){
            if (lost)
            {
                watcher();
                return done;
            }
            (pending ??= new Set()).add(watcher);
            return ()=>void pending?.delete(watcher);
        },
        lose(){
            lost = true;
            const hearing = pending;
            pending = null;
            if (hearing)
            {
                for (const watcher of hearing)
                {
                    watcher();
                }
            }
        },
    };
}
