/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCallLater } from './call-later.js';

test('two calls wait at once, each its own time, and a timer that fired serves the next', ()=>{
    // A hook's timeout and a picture held back are asked for of one clock.
    /** @type {{ due: number, fired: (() => void) | null }[]} */
    const timers = [];
    let clock = 100;
    const later = createCallLater({
        createTimer: ()=>timers[timers.push({ due: Infinity, fired: null }) - 1],
        timeNow: ()=>clock,
        armTimer: (timer, due, _period, fired)=>{
            Object.assign(timer, { due, fired });
            return true;
        },
    }, 'test');
    const advance = (/** @type {number} */ by)=>{
        clock += by;
        timers.filter(timer=>timer.due <= clock).forEach(timer=>{
            timer.due = Infinity;
            timer.fired?.();
        });
    };
    /** @type {string[]} */
    const ran = [];
    assert.equal(later(300, ()=>ran.push('hook')), true);
    assert.equal(later(250, ()=>{
        ran.push('picture');
        later(100, ()=>ran.push('again'));
    }), true);
    advance(249);
    assert.deepEqual(ran, []);
    advance(1);
    assert.deepEqual(ran, ['picture']);
    advance(50);
    assert.deepEqual(ran, ['picture', 'hook']);
    advance(50);
    assert.deepEqual(ran, ['picture', 'hook', 'again']);
    assert.equal(timers.length, 2);
    let made = 0;
    const refused = createCallLater({ createTimer: ()=>({ number: made++ }), timeNow: ()=>0,
        armTimer: ()=>false }, 'refused');
    assert.deepEqual([refused(1, ()=>{}), refused(1, ()=>{}), made], [false, false, 1],
        'a timer that was not armed serves the next');
    assert.equal(createCallLater({ createTimer: ()=>null, timeNow: ()=>0,
        armTimer: ()=>true }, 'none')(1, ()=>{}), false, 'no clock');
});
