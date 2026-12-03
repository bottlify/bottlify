/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAccount } from '@bottlify/cellar';
import { createRunAccount, translationShare } from './account.js';

const MIB = 1 << 20;

test('the translator\'s modules take their share of the machine and never the guest\'s room',
    ()=>{
        // Doom 3's demo under 2 GiB: its runtimes' modules grew to 1.29 GB, the cache was
        // squeezed to 30 MB and a heap block of 2 MB was refused.
        const machine = 2048 * MIB;
        const account = openAccount(createRunAccount({ machineMemory: machine }));
        assert.equal(account.bound('translation'), translationShare(machine));
        account.take(484 * MIB, 'engine');
        account.take(224 * MIB, 'cache');
        account.take(256 * MIB, 'guest');
        // The runtimes take module after module, as a level loads.
        let taken = 0;
        while (account.take(4 * MIB, 'translation'))
        {
            taken += 4 * MIB;
        }
        assert.ok(taken <= translationShare(machine), 'no more than its share');
        assert.equal(account.take(48 * MIB, 'guest'), true, 'the guest\'s heap still grows');
        assert.equal(openAccount(createRunAccount({})).bound('translation'), Infinity,
            'no machine, no share');
    });
