/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's accounts as a test makes them: the run's own (`createRunAccount`),
 * in memory, of no limit unless the test names the machine's or the tab's, so
 * a host a test builds takes and gives back as every host of a run does.
 */

import { createRunAccount } from '../cache/account.js';

/** @param {{ machineMemory?: number, tabMemory?: number, cacheBytes?: number }} [sizes] */
export const testAccount = (sizes = {})=>createRunAccount(sizes);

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

