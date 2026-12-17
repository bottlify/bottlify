/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceLoss } from './loss.js';

test('loss releases subscriptions once and keeps the original listeners during delivery', ()=>{
    const { watch, lose } = deviceLoss();
    /** @type {string[]} */
    const heard = [];
    watch(()=>assert.fail('the machine left before loss'))();
    watch(()=>{
        heard.push('first');
        leave();
        watch(()=>heard.push('late'));
        lose();
    });
    const leave = watch(()=>heard.push('second'));
    lose();
    leave();
    lose();
    watch(()=>heard.push('after'))();
    assert.deepEqual(heard, ['first', 'late', 'second', 'after']);
});
