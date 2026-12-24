/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A translation store a tool or a test opens on its own directory. It opens a
 * keeper of the run's cache (`run-cache.js`), which a layer may not import, so
 * it is beside the facade and the cpu layer only holds the store over a keeper
 * (`createCacheTranslationStore`).
 */

import { createCacheTranslationStore } from '../layers/cpu/internal/translation-store.js';
import { openRunCache } from './run-cache.js';

/** @typedef {import('../layers/cpu/internal/translation-store.js').SeedableStore} SeedableStore */

/**
 * A store of its own over a directory shaped as the origin's file system (a
 * tool's folder on its disk, a test's in memory): a keeper of the run's cache
 * opened on the origin's store there (`openRunCache`), its records bodies of
 * it as an app's are of its run's. Its close saves and closes that keeper. A
 * directory another keeper holds is refused: nothing kept would be the next
 * run's.
 *
 * @param {any} root @param {string} name  the bundle's
 * @param {import('../layers/cpu/engine.js').RecordFrames} frames  the translator's
 * @param {{ budget?: number }} [options]  the keeper's, 64 MiB by default
 * @returns {Promise<SeedableStore>}
 */
export async function createDirectoryTranslationStore(root, name, frames,
    { budget = 64 << 20 } = {})
{
    /** @type {string | null} */
    let lost = null;
    const run = await openRunCache({ budget, store: root, onLoss: detail=>{
        lost ??= detail;
    } });
    if (lost !== null || !run.persistent)
    {
        run.close();
        throw new Error(`translation store: ${lost ?? 'no store opened'}`);
    }
    const store = createCacheTranslationStore(run, name, frames);
    return { ...store,
        async close(){
            await store.close();
            run.close();
        } };
}
