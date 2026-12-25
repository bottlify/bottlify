/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { waitingParent } from '../../../tools/fixtures/spawn-program.mjs';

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
 * The launched program's tables by their layer's name: as it ended, their numbers alone, or whole
 * as last asked for while it ran (`whole`), which a test's program must run long enough for. Fails
 * where it ran in no worker: a test that says one would say nothing of it.
 *
 * @param {any} app
 * @returns {(name: string, whole?: boolean) => any}
 */
export function tablesOfLaunched(app){
    /** @type {any[] | null} */
    let ended = null;
    /** Whole, each as last answered: a process being made or taken down has empty ones.
     * @type {Map<string, any>} */
    const seen = new Map();
    let across = false;
    const looking = setInterval(async()=>{
        const [, second] = app.debug.processes();
        const tables = second ? await Promise.resolve(app.debug.diagnosticsOf(second.id))
            .catch(()=>null) : null;
        for (const { name, metrics } of tables ?? [])
        {
            Object.keys(metrics ?? {}).length > 0 && seen.set(name, metrics);
        }
    }, 50);
    app.on('process-started', (/** @type {any} */ event)=>{
        across ||= event.worker === true;
    });
    app.on('process-resumed', (/** @type {any} */ event)=>{
        clearInterval(looking);
        ended ??= event.diagnostics;
    });
    return (name, whole = false)=>{
        if (!across)
        {
            throw new Error('the launched program ran in no worker of its own');
        }
        return whole ? seen.get(name) ?? null
            : ended?.find((/** @type {any} */ one)=>one.name === name)?.metrics ?? null;
    };
}
