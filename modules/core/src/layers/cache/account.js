/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's account, Cellar's: the one budget every byte the run holds is
 * taken from, by kind, the run's cache's segments (the bundles' blocks among
 * their bodies) among them, made once by the run (`app.js`) and handed to every process.
 */

import { createAccountMemory } from '@bottlify/cellar';

const MIB = 1024 * 1024;

/**
 * The bytes of shared memory the run's cache holds bodies in, at most, unless
 * the run names its own (`AppOptions.cache.budget`): the bundles' blocks a
 * start reads before its first frame, 64 MiB, and the reads it kept before,
 * 32 MiB for ranges read again and one range alone up to 128 MiB, fit - one
 * keeper, one budget, the blocks' bodies among the others'.
 */
export const RUN_CACHE_BYTES = 224 * MIB;

/**
 * The most of a machine's memory the translator's modules hold together: half.
 * They are a cache that would fill all of it, the runtimes letting their
 * coldest go only when a take of theirs is refused, while the guest and the
 * run's cache, which cannot make them give room from another thread, were
 * refused: Doom 3's demo under 2 GiB held 1.29 GB of modules, its cache
 * squeezed to 30 MB and a heap block of 2 MB refused (engine 484 MB, guest
 * 256 MB and the cache's 224 MB fit beside half). At its share a runtime lets
 * its coldest modules go (`roadmap/decisions.md` A294).
 *
 * @param {number} limit  the machine's memory, bytes
 */
export const translationShare = limit=>(limit === Infinity ? Infinity : Math.floor(limit / 2));

/**
 * The run's account (Cellar's): the machine's memory, `machineMemory` bytes
 * (none: no limit), and what it is held for, by kind - the guests' memories,
 * the engine's own parts (a keeper's own memory beside its segments among
 * them: `controlKind`), the translator's modules (at most their share,
 * `translationShare`), the run's cache's
 * segments (at most `cacheBytes`), the bundles' blocks among their bodies.
 * Every process of the run is handed it and takes from it on its own holder
 * (`roadmap/decisions.md` A243).
 *
 * @param {{ machineMemory?: number, cacheBytes?: number }} [sizes]
 */
export function createRunAccount(sizes = {}){
    const { machineMemory, cacheBytes = RUN_CACHE_BYTES } = sizes;
    const limit = machineMemory !== undefined && machineMemory > 0 ? machineMemory : Infinity;
    return createAccountMemory({ limit, kinds: { cache: cacheBytes,
        guest: Infinity, engine: Infinity, translation: translationShare(limit) } });
}
