/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS } from '../../../cork/src/runtime/settings.js';
import { JAVASCRIPT_ONLY, withEmitter } from './cork-emitter.js';
import { corkArtifacts } from './system-host.js';

/** @param {object} [config] */
const emitterOf = config=>/** @type {any} */ (withEmitter(config && { config })).config.emitRust;

test('a run that says nothing of its emitter has the one in Rust, on workers', ()=>{
    assert.deepEqual(withEmitter(undefined), { config: { emitRust: 'alone', worker: true } });
    assert.deepEqual(withEmitter({ moduleUrl: 'here', config: { feed: 'slice', worker: true } }),
        { moduleUrl: 'here', config: { feed: 'slice', worker: true, emitRust: 'alone' } });
    assert.match(corkArtifacts(withEmitter(undefined)).moduleUrl, /index-rust\.js$/);
});

test('one named stands; with no worker, or an ask the Rust does not answer, it is JavaScript\'s',
    ()=>{
        for (const emitRust of [false, true, 'counted', 'alone'])
        {
            assert.equal(emitterOf({ emitRust, worker: false }), emitRust);
        }
        assert.equal(emitterOf({ worker: false }), false);
        assert.equal(emitterOf({ feed: 'slice' }), false);
        for (const name of JAVASCRIPT_ONLY)
        {
            assert.ok(name in SETTINGS || name === 'workerUrl', `${name} is no setting of cork's`);
            assert.equal(emitterOf({ [name]: true }), false, name);
        }
        assert.equal(emitterOf({ leaveOut: [], blockProfile: false }), 'alone');
    });
