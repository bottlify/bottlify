/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's accounts, Cellar's, made once by the run (`app.js`) and handed to
 * every process: the machine's, what lies in the guest's memory, and the
 * tab's, what the shell holds outside it (`roadmap/decisions.md` A243); and a
 * count of the wasm its engines were given to compile, which bounds nothing.
 */

import { accountBytes, createAccountMemory, openAccount } from '@bottlify/cellar';

const MIB = 1024 * 1024;

/**
 * The bytes of shared memory the run's cache holds bodies in, at most, unless
 * the run names its own (`AppOptions.cache.budget`): the bundles' blocks a
 * start reads before its first frame, 64 MiB, with room for the run's other
 * bodies beside them - one keeper, one budget.
 */
export const RUN_CACHE_BYTES = 224 * MIB;

/**
 * @typedef {{ machine: import('@bottlify/cellar').AccountMemory,
 *     tab: import('@bottlify/cellar').AccountMemory,
 *     code: import('@bottlify/cellar').AccountMemory }} RunAccounts
 */

/** @param {number | undefined} bytes */
const limitOf = bytes=>(bytes !== undefined && bytes > 0 ? bytes : Infinity);

/**
 * The run's accounts' shapes: the machine's - the guests' memories, the run's cache's
 * segments and its keeper's own records - and the tab's - the engine's own parts and
 * the translator's modules - and that of the wasm compiled and not yet collected
 * (`compiled-bytes.js`), held by the translator or let go of.
 *
 * @param {{ machineMemory?: number, tabMemory?: number, cacheBytes?: number }} sizes
 */
export const runAccountShapes = ({ machineMemory, tabMemory, cacheBytes = RUN_CACHE_BYTES })=>({
    machine: { limit: limitOf(machineMemory),
        kinds: { cache: cacheBytes, guest: Infinity, keeper: Infinity } },
    tab: { limit: limitOf(tabMemory), kinds: { engine: Infinity, translation: Infinity } },
    code: { limit: Infinity, kinds: { machine: Infinity } },
});

/**
 * The run's accounts, the first two neither taking room from the other (the owner's
 * ruling, 2026-12-03), placed in the run's memory (`run`, Cellar's `createMemory`)
 * as every primitive of the run is. The machine's: `machineMemory` bytes (none: no
 * limit) for the guests' memories and the run's cache. The tab's: `tabMemory`
 * bytes (none unless named) for the engine's own parts and the translator's
 * modules, which let their coldest go where it has no room. A process holds its
 * part of each on one holder number (`claimRunHolder`).
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {{ machineMemory?: number, tabMemory?: number, cacheBytes?: number }} [sizes]
 * @returns {RunAccounts}
 */
export function createRunAccount(run, sizes = {}){
    const { machine, tab, code } = runAccountShapes(sizes);
    /** @param {{ limit: number, kinds: Record<string, number> }} shape */
    const placed = shape=>createAccountMemory({ ...shape, memory: run.memory,
        at: run.place(accountBytes(), { name: 'count' }) });
    return { machine: placed(machine), tab: placed(tab), code: placed(code) };
}

/**
 * A holder for a process, the same number in every account: -1 where all are held. Every holder
 * is claimed and released through here, so the accounts' free numbers are the same and their
 * first free one agrees.
 *
 * @param {RunAccounts} accounts
 */
export function claimRunHolder(accounts){
    const each = accountsOf(accounts);
    const claimed = each.map(account=>account.claim());
    const [holder] = claimed;
    if (claimed.some(other=>other !== holder))
    {
        claimed.forEach((other, i)=>other >= 0 && each[i].release(other));
        throw new Error(`account: holders ${claimed.join(', ')} of the machine, the tab and the`
            + ' code: a holder claimed or released past claimRunHolder');
    }
    return holder;
}

/**
 * Everything `holder` holds of the machine's and the tab's accounts given back: the bytes. Its
 * wasm is counted no more, which is not memory given back beside theirs.
 *
 * @param {RunAccounts} accounts @param {number} holder
 */
export function releaseRunHolder(accounts, holder){
    const [machine, tab] = accountsOf(accounts).map(account=>account.release(holder));
    return machine + tab;
}

/** @param {RunAccounts} accounts */
function accountsOf({ machine, tab, code }){
    return [machine, tab, code].map(account=>openAccount(account));
}
