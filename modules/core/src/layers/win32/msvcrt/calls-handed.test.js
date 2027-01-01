/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallsHanded } from './calls-handed.js';

test('the calls handed over are told a line each, the most first, and no more than a report keeps',
    ()=>{
        const handed = createCallsHanded();
        handed.note('fread', 'past the window');
        handed.note('sprintf', 'a double');
        handed.note('fread', 'no row');
        handed.note('fread', 'no row');
        handed.note('fread', 'no row');
        handed.note('sprintf', 'a double');
        assert.deepEqual(Object.entries(handed.diagnostics()), [
            ['fread', 'no row 3; past the window 1'], ['sprintf', 'a double 2']]);
        for (let k = 0; k < 20; k++)
        {
            handed.note(`f${k}`, 'why');
        }
        assert.equal(Object.keys(handed.diagnostics()).length, 12);
    });
