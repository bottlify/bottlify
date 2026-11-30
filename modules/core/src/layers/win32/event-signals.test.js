/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEventSignals } from './event-signals.js';

/** A kernel with one event, 4, and the resolve the handle table has. */
const fakeKernel = ()=>{
    /** @type {string[]} */
    const calls = [];
    const event = {};
    return {
        calls,
        kernel: {
            handles: {
                resolve: (/** @type {number} */ handle, /** @type {string} */ type = 'event')=>{
                    if (handle !== 4)
                    {
                        throw new Error(`Invalid handle 0x${handle.toString(16)}`);
                    }
                    assert.equal(type, 'event');
                    return event;
                },
            },
            setEvent: (/** @type {any} */ e)=>calls.push(e === event ? 'set' : '?'),
            resetEvent: (/** @type {any} */ e)=>calls.push(e === event ? 'reset' : '?'),
        },
    };
};

test('an invalid handle is FALSE and a divergence, not silence', ()=>{
    const { kernel, calls } = fakeKernel();
    /** @type {string[]} */
    const said = [];
    const signals = createEventSignals(kernel, (api, detail)=>said.push(`${api}: ${detail}`));
    assert.equal(signals.set(0x40b4), false);
    assert.equal(signals.reset(0x40b4), false);
    assert.deepEqual(calls, []);
    assert.equal(said.length, 2);
    assert.match(said[0], /^SetEvent: Invalid handle 0x40b4: answered FALSE, ERROR_INVALID_HANDLE/);
    assert.match(said[1], /^ResetEvent: /);
});

test('a valid handle sets and resets the event and says nothing', ()=>{
    const { kernel, calls } = fakeKernel();
    /** @type {string[]} */
    const said = [];
    const signals = createEventSignals(kernel, api=>said.push(api));
    assert.equal(signals.set(4), true);
    assert.equal(signals.reset(4), true);
    assert.deepEqual(calls, ['set', 'reset']);
    assert.deepEqual(said, []);
});

test('a fault in the kernel itself is not taken for a bad handle', ()=>{
    const { kernel } = fakeKernel();
    kernel.setEvent = ()=>{
        throw new Error('broken');
    };
    assert.throws(()=>createEventSignals(kernel, undefined).set(4), /broken/);
});
