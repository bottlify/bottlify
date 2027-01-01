/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's accounts as a test makes them: the run's shapes (`runAccountShapes`), of no
 * limit unless the test names the machine's or the tab's, so a host a test builds takes
 * and gives back as every host of a run does. Each in a buffer of its own, as a test
 * makes thousands and a run's memory would keep every one placed.
 */

import { createAccountMemory, createMemory } from '@bottlify/cellar';
import { runAccountShapes } from '../cache/account.js';

/** The test file's run memory, which attaches the workers its tests start. */
export const testRun = await createMemory({ memory: { hot: 16 << 20 } });

/**
 * @param {{ machineMemory?: number, tabMemory?: number, cacheBytes?: number }} [sizes]
 * @returns {import('../cache/account.js').RunAccounts}
 */
export const testAccount = (sizes = {})=>{
    const { machine, tab, code } = runAccountShapes(sizes);
    return { machine: createAccountMemory(machine), tab: createAccountMemory(tab),
        code: createAccountMemory(code) };
};

/**
 * What an executor a test opens asks of the account across its link
 * (`createRemoteExecutor`'s `account`): no cache to make room, and a refusal
 * or a loss the test did not expect fails it.
 */
export const testAccountCalls = Object.freeze({
    room: null,
    refused: (/** @type {any} */ refusal)=>{
        throw new Error(`cpu: the test's account refused ${JSON.stringify(refusal)}`);
    },
    lost: (/** @type {string} */ detail)=>{
        throw new Error(`cpu: the test lost ${detail}`);
    },
});

/**
 * A page file for a test: each frame put out as a copy by name, the run cache's keeper's
 * stand-in.
 */
export function testPageFile(){
    /** @type {Map<string, Uint8Array>} */
    const out = new Map();
    return {
        out,
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            out.set(name, view.slice());
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            const kept = out.get(name);
            kept && view.set(kept);
            return kept !== undefined;
        },
        drop: (/** @type {string} */ name)=>out.delete(name),
    };
}

/**
 * Losses that are the program's: a translation the run's cache had no room to keep is not, said by
 * the process's own store (`cork`) or for another executor (`cpu`, `store-relay.js`).
 */
export const ownLosses = (/** @type {string[]} */ losses)=>losses.filter(one=>
    !/^(?:cork|cpu): the translation store/.test(one));
