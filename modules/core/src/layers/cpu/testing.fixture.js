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
    const { machine, tab } = runAccountShapes(sizes);
    return { machine: createAccountMemory(machine), tab: createAccountMemory(tab) };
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

