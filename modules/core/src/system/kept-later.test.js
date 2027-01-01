/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keptLater } from './kept-later.js';

test('what comes is kept once no more has come for a while, and within ten seconds of the first',
    context=>{
        context.mock.timers.enable({ apis: ['setTimeout'] });
        let now = 0, kept = 0;
        const pass = (/** @type {number} */ ms)=>{
            now += ms;
            context.mock.timers.tick(ms);
        };
        const later = keptLater(()=>{
            kept++;
        }, ()=>now);
        const seconds = (/** @type {number} */ count)=>{
            for (let k = 0; k < count * 10; k++)
            {
                pass(100);
            }
        };
        later.came();
        seconds(2.4);
        assert.equal(kept, 0);
        later.came();
        seconds(0.5);
        assert.equal(kept, 0, 'more came since');
        seconds(2.5);
        assert.equal(kept, 1);
        pass(20_000);
        assert.equal(kept, 1, 'nothing came');
        for (let at = 0; at < 10_500; at += 500)
        {
            later.came();
            pass(500);
        }
        assert.equal(kept, 2, 'though more comes on and on');
        later.came();
        later.end();
        pass(20_000);
        assert.equal(kept, 2);
    });
