/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withEmitter } from './cork-emitter.js';
import { corkArtifacts } from './system-host.js';

/** @param {object} [config] @param {'x86' | 'amd64'} [machine] @param {number} [memory] */
const emitterOf = (config, machine = 'x86', memory = 2 ** 30)=>/** @type {any} */ (
    withEmitter(config && { config }, machine, memory)).config.emitRust;

/** @param {() => void} body  as a page has it */
const onPage = body=>{
    const { Worker } = globalThis;
    globalThis.Worker = /** @type {any} */ (class {});
    try
    {
        body();
    }
    finally
    {
        globalThis.Worker = Worker;
    }
};

test('a page\'s run that says nothing of its emitter has the one in Rust', ()=>onPage(()=>{
    assert.equal(emitterOf(), 'alone');
    assert.deepEqual(withEmitter({ moduleUrl: 'here', config: { hotThreshold: 2 } }, 'x86', 1),
        { moduleUrl: 'here', config: { hotThreshold: 2, emitRust: 'alone' } });
    assert.match(corkArtifacts(withEmitter(undefined, 'x86', 1)).moduleUrl, /index-rust\.js$/);
    assert.equal(emitterOf({}, 'amd64'), false, 'not at 64 bits yet');
    assert.equal(emitterOf({}, 'x86', 2 ** 32), 'alone');
    assert.equal(emitterOf({}, 'x86', 2 ** 32 + 65536), false, 'nor in a memory64');
}));

test('one named stands; with no worker, or an ask the Rust does not answer, it is JavaScript\'s',
    ()=>{
        assert.equal(emitterOf(), false, 'Node, which has no worker unasked');
        assert.equal(emitterOf({ worker: true }), 'alone');
        onPage(()=>{
            for (const emitRust of [false, true, 'counted', 'alone'])
            {
                assert.equal(emitterOf({ emitRust, worker: false }, 'amd64'), emitRust);
            }
            assert.equal(emitterOf({ worker: false }), false);
            assert.equal(emitterOf({ feed: 'slice' }), false);
            assert.equal(emitterOf({ feed: 'slice', worker: true }), 'alone');
            for (const [name, value] of /** @type {[string, any][]} */ ([['translateFirst', true],
                ['callReturn', false], ['leafCalls', false], ['maxRegionBlocks', 256]]))
            {
                assert.equal(emitterOf({ [name]: value }), false, name);
            }
            assert.equal(emitterOf({ blockProfile: true, maxRegionBlocks: 16, leafCalls: true,
                formDepth: undefined }), 'alone');
        });
    });
