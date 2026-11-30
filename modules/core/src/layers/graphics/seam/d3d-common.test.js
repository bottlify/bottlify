/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { andThen, createGuestSelection, createScreenState, createTrapFilter }
    from './d3d-common.js';

test('andThen runs at once on a plain answer and after a promise', async()=>{
    assert.equal(andThen(5, value=>value + 1), 6);
    assert.equal(await andThen(Promise.resolve(5), value=>value + 1), 6);
});

test('a routine is trapped by its name or by its group', ()=>{
    const kept = createTrapFilter(new Set(['GetViewport', 'locks']));
    assert.equal(kept('GetViewport', 'getters'), false);
    assert.equal(kept('Lock', 'locks'), false);
    assert.equal(kept('GetTransform', 'getters'), true);
});

test('guestsBut gives the table back whole when nothing is trapped, else the kept ones', ()=>{
    const guests = { GetViewport: ()=>1, SetViewport: ()=>2, GetTransform: ()=>3 };
    const getters = new Set(['GetViewport', 'GetTransform']);
    const all = createGuestSelection(new Set(), getters);
    assert.equal(all.guestsBut('ring', guests), guests);
    const some = createGuestSelection(new Set(['getters']), getters);
    assert.deepEqual(Object.keys(some.guestsBut(some.deviceGroup, guests)), ['SetViewport']);
    const named = createGuestSelection(new Set(['SetViewport']), getters);
    assert.deepEqual(Object.keys(named.guestsBut('ring', guests)), ['GetViewport', 'GetTransform']);
});

test('a windowed device takes the screen at its first frame, a full-screen one at once', ()=>{
    /** @type {any[][]} */
    const told = [];
    const state = createScreenState({
        screen: ()=>({ width: 1024, height: 768 }),
        resolution: (...args)=>told.push(args),
        focusWindows: null,
    });
    const device = { release: ()=>0 };
    state.takeScreen(device, { windowed: true, backBufferWidth: 640, backBufferHeight: 480 }, 7);
    assert.deepEqual(told, [], 'a windowed device sets no mode');
    state.showScreen(device);
    assert.deepEqual(told, [[640, 480, { window: 7, fullscreen: false }]]);
    state.showScreen(device);
    assert.equal(told.length, 1, 'the first frame only');

    told.length = 0;
    state.takeScreen(device, { windowed: false, backBufferWidth: 800, backBufferHeight: 600 }, 7);
    assert.equal(state.fullScreen.has(device), true);
    assert.deepEqual(told, [[800, 600], [800, 600, { window: 7, fullscreen: true }]]);
    device.release();
    assert.equal(state.fullScreen.has(device), false, 'the last Release gives the mode back');
});
