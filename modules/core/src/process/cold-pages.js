/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openWorker } from '../system/open-worker.js';
import { openHints } from './cold-hints.js';

/**
 * One optional clock for the run. The scanner never waits for a call into
 * the game. Existing page-file owners settle its requests at safe points.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {(detail: string)=>void} lost
 */
export async function collectPages(run, lost){
    const hints = openHints(run);
    const free = ()=>{
        hints.stop();
        run.give(hints.at);
    };
    const worker = await openWorker(new URL('./cold-pages.worker.js', import.meta.url),
        'Cellar cold pages').catch(e=>{
        free();
        throw e;
    });
    let attached = false;
    let closing = false;
    worker.onLost(detail=>{
        if (!closing)
        {
            hints.stop();
            lost(detail);
        }
    });
    const close = async()=>{
        if (closing)
        {
            return;
        }
        closing = true;
        hints.stop();
        try
        {
            const force = attached && await run.leave(worker.raw, { withinMs: 2000 })
                .catch(()=>true) !== null;
            if (force)
            {
                await run.end(worker.raw).catch(()=>worker.terminate());
            }
            else
            {
                await worker.terminate();
            }
        }
        finally
        {
            free();
        }
    };
    try
    {
        await run.attach(worker.raw, { extra: hints.at, link: { capacity: 1024 } });
        attached = true;
        return close;
    }
    catch (e){
        await close();
        throw e;
    }
}
