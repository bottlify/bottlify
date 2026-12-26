/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitByRustHere, withEmitter } from './cork-emitter.js';
import { corkArtifacts } from './system-host.js';

/** @param {object} [config] @param {'x86' | 'amd64'} [machine] */
const emitterOf = (config, machine = 'x86')=>/** @type {any} */ (
    withEmitter(config && { config }, machine)).config.emitRust;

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

// What holds in a pass by the Rust is asked by name below, in whichever pass this runs.
emitByRustHere(false);

test('a page\'s run that says nothing of its emitter has the one in Rust', ()=>onPage(()=>{
    assert.equal(emitterOf(), 'alone');
    assert.deepEqual(withEmitter({ moduleUrl: 'here', config: { hotThreshold: 2 } }, 'x86'),
        { moduleUrl: 'here', config: { hotThreshold: 2, emitRust: 'alone' } });
    assert.match(corkArtifacts(withEmitter(undefined, 'x86')).moduleUrl, /index-rust\.js$/);
    assert.equal(emitterOf({}, 'amd64'), false, 'not at 64 bits yet');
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
            assert.equal(/** @type {any} */ (withEmitter({}, 'x86', true)).config.emitRust, false, 'a stretch');
            assert.equal(emitterOf({ worker: false }), false);
            assert.equal(emitterOf({ feed: 'slice' }), false);
            assert.equal(emitterOf({ feed: 'slice', worker: true }), 'alone');
            for (const [name, value] of /** @type {[string, any][]} */ ([['translateFirst', true],
                ['leafCalls', false], ['maxRegionBlocks', 256], ['blockProfile', true],
                ['formsApart', false], ['leaveOut', ['x87']], ['interpretRange', [0, 1]],
                ['watchWrites', [{ from: 0, to: 4 }]], ['wasmInterpreter', false],
                ['traceStore', true]]))
            {
                assert.equal(emitterOf({ [name]: value }), false, name);
            }
            assert.equal(emitterOf({ blockProfile: false, leaveOut: [], interpretRange: null,
                maxRegionBlocks: 16, leafCalls: true, formDepth: undefined }), 'alone');
        });
    });

test('in a pass by the Rust a run in Node has it on its own thread, unless it asks otherwise', ()=>{
    emitByRustHere();
    try
    {
        for (const machine of /** @type {const} */ (['x86', 'amd64']))
        {
            assert.deepEqual(withEmitter(undefined, machine),
                { config: { emitRust: 'alone', worker: 'here' } });
        }
        assert.equal(emitterOf({ worker: false }), false);
        assert.equal(emitterOf({ emitRust: false }), false);
        assert.equal(emitterOf({ translateFirst: true }), false);
    }
    finally
    {
        emitByRustHere(false);
    }
});
