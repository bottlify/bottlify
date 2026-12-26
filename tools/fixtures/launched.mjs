/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { waitingParent } from './spawn-program.mjs';

/**
 * `createApp`'s options for a program that is to run in a worker of its own: the run's first runs
 * on the engine's thread, so this one is started by a launcher, which waits for it and ends with
 * its code.
 *
 * @param {Record<string, any>} options  the program's
 * @returns {any}
 */
export function launched({ executable, imagePath = 'C:\\program.exe', files = [], ...options }){
    return { concurrency: 2, ...options, executable: waitingParent(imagePath),
        imagePath: 'C:\\launcher.exe', files: [...files, { path: imagePath, bytes: executable }] };
}

/**
 * The launched program's tables by their layer's name, as it ended: their numbers, and how long
 * their lists are. Fails where it ran in no worker: a test that says one would say nothing of it.
 *
 * @param {any} app
 * @returns {(name: string) => any}
 */
export function tablesOfLaunched(app){
    /** @type {any[] | null} */
    let ended = null;
    let across = false;
    app.on('process-started', (/** @type {any} */ event)=>{
        across ||= event.worker === true;
    });
    app.on('process-resumed', (/** @type {any} */ event)=>{
        ended ??= event.diagnostics;
    });
    return name=>{
        if (!across)
        {
            throw new Error('the launched program ran in no worker of its own');
        }
        return ended?.find((/** @type {any} */ one)=>one.name === name)?.metrics ?? null;
    };
}
