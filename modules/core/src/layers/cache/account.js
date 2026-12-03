/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's accounts, Cellar's, made once by the run (`app.js`) and handed to
 * every process: the machine's, what lies in the guest's memory, and the
 * tab's, what the shell holds outside it (`roadmap/decisions.md` A243).
 */

import { createAccountMemory, createArena, openAccount } from '@bottlify/cellar';

const MIB = 1024 * 1024;

/**
 * The bytes of shared memory the run's cache holds bodies in, at most, unless
 * the run names its own (`AppOptions.cache.budget`): the bundles' blocks a
 * start reads before its first frame, 64 MiB, and the reads it kept before,
 * 32 MiB for ranges read again and one range alone up to 128 MiB, fit - one
 * keeper, one budget, the blocks' bodies among the others'.
 */
export const RUN_CACHE_BYTES = 224 * MIB;

/** The memory both accounts' words lie in: one wasm page holds them with room. */
const ACCOUNTS_BYTES = 65536;

/**
 * @typedef {{ machine: import('@bottlify/cellar').AccountMemory,
 *     tab: import('@bottlify/cellar').AccountMemory }} RunAccounts
 */

/**
 * The run's two accounts, neither taking room from the other (the owner's
 * ruling, 2026-12-03). The machine's: `machineMemory` bytes (none: no limit)
 * for the guests' memories, the run's cache's segments (at most `cacheBytes`)
 * and its keeper's own records beside them (`keeper`). The tab's: `tabMemory`
 * bytes (none unless named) for the engine's own parts and the translator's
 * modules, which let their coldest go where it has no room. A process holds
 * its part of both on one holder number (`claimRunHolder`).
 *
 * @param {{ machineMemory?: number, tabMemory?: number, cacheBytes?: number }} [sizes]
 * @returns {RunAccounts}
 */
export function createRunAccount(sizes = {}){
    const { machineMemory, tabMemory, cacheBytes = RUN_CACHE_BYTES } = sizes;
    /** @param {number | undefined} bytes */
    const limitOf = bytes=>(bytes !== undefined && bytes > 0 ? bytes : Infinity);
    // Both accounts' words in one memory of a wasm page: one place outside the
    // machine's RAM, until the kernel's pool holds them (one-machine-buffer.md, 5).
    const memory = createArena({ most: ACCOUNTS_BYTES });
    return {
        machine: createAccountMemory({ limit: limitOf(machineMemory),
            kinds: { cache: cacheBytes, guest: Infinity, keeper: Infinity }, memory }),
        tab: createAccountMemory({ limit: limitOf(tabMemory),
            kinds: { engine: Infinity, translation: Infinity }, memory }),
    };
}

/**
 * A holder for a process, the same number in both accounts: -1 where every
 * one is held. Every holder is claimed and released through here, so the two
 * accounts' free numbers are the same and their first free one agrees.
 *
 * @param {RunAccounts} accounts
 */
export function claimRunHolder(accounts){
    const machine = openAccount(accounts.machine);
    const tab = openAccount(accounts.tab);
    const holder = machine.claim();
    if (holder < 0)
    {
        return holder;
    }
    const tabHolder = tab.claim();
    if (tabHolder !== holder)
    {
        machine.release(holder);
        if (tabHolder >= 0)
        {
            tab.release(tabHolder);
        }
        throw new Error(`account: holder ${holder} of the machine is ${tabHolder} of the tab:`
            + ' a holder claimed or released past claimRunHolder');
    }
    return holder;
}

/**
 * Everything `holder` holds of both accounts given back: the bytes.
 *
 * @param {RunAccounts} accounts @param {number} holder
 */
export function releaseRunHolder(accounts, holder){
    return openAccount(accounts.machine).release(holder)
        + openAccount(accounts.tab).release(holder);
}
