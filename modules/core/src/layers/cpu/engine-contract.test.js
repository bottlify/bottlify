/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cork from '@bottlify/cork';
import { ENGINE_CONTRACT, engineContractProblem } from './engine.js';

test('the cork core depends on implements the contract this core needs', ()=>{
    assert.equal(cork.contract, ENGINE_CONTRACT);
    assert.equal(engineContractProblem(cork, 'cork'), null);
});

test('an engine of another contract, or of none, is refused with a reason', ()=>{
    // The one before this core's, and the one after.
    for (const contract of [ENGINE_CONTRACT - 1, ENGINE_CONTRACT + 1])
    {
        assert.match(engineContractProblem({ contract }, '/x.js') ?? '', new RegExp(
            `implements contract ${contract}, this core needs ${ENGINE_CONTRACT}`));
    }
    assert.match(engineContractProblem({}, '/x.js') ?? '', /implements contract none/);
    assert.match(engineContractProblem({ contract: ENGINE_CONTRACT }, '/x.js') ?? '',
        /has no recordFrames/);
});
