/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whyPrinted } from './print-handed.js';

test('a printer\'s call is told by the conversion its code may not take', ()=>{
    for (const [format, why] of [['%d of %s', 'its length'], ['%5.2f ms', '%f'], ['%-8ls|%f', '%s'],
        ['%S', '%S'], ['%hs', '%s'], ['100%% %a', '%a'], ['%I64d %llu %zu', 'its length'],
        ['%Z', '%Z'], ['%y', '%y'], ['', 'its length']])
    {
        assert.equal(whyPrinted(format, false), why, format);
    }
    assert.equal(whyPrinted(null, false), 'no format or no buffer');
    assert.equal(whyPrinted('%d', true), 'no format or no buffer');
});
