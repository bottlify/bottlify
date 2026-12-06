/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's accounts as a test makes them: the run's own (`createRunAccount`),
 * placed in one run memory the test file's every account shares, of no limit
 * unless the test names the machine's or the tab's, so a host a test builds
 * takes and gives back as every host of a run does.
 */

import { createMemory } from '@bottlify/cellar';
import { createRunAccount } from '../cache/account.js';

/** The test file's run memory: Cellar's head and the small ranges accounts are placed in. */
export const testRun = await createMemory({ memory: { hot: 16 << 20 } });

/** @param {{ machineMemory?: number, tabMemory?: number, cacheBytes?: number }} [sizes] */
export const testAccount = (sizes = {})=>createRunAccount(testRun, sizes);

/**
 * What an executor a test opens asks of the account across its link
 * (`createRemoteExecutor`'s `account`): no cache to make room, and a refusal
 * the test did not expect fails it.
 */
export const testAccountCalls = Object.freeze({
    room: null,
    refused: (/** @type {any} */ refusal)=>{
        throw new Error(`cpu: the test's account refused ${JSON.stringify(refusal)}`);
    },
});

