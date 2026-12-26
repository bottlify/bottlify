/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitByRustHere, withEmitter, withStarters } from './cork-emitter.js';
import { enginePacing } from '../host/engine-pacing.js';
import { corkArtifacts } from './system-host.js';

/** @param {object} [config] */
const emitterOf = config=>/** @type {any} */ (withEmitter(config && { config })).config.emitRust;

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
    const here = withEmitter({ config: { worker: 'here' } });
    assert.deepEqual(here.config, { worker: 'here', emitRust: 'alone' });
    assert.deepEqual(withEmitter({ moduleUrl: 'here', config: { hotThreshold: 2 } }),
        { moduleUrl: 'here', config: { hotThreshold: 2, emitRust: 'alone', worker: true } });
    assert.match(corkArtifacts(withEmitter(undefined)).moduleUrl, /index-rust\.js$/);
}));

test('one named stands; with no worker, or an ask the Rust does not answer, it is JavaScript\'s',
    ()=>{
        assert.equal(emitterOf(), false, 'Node, which has no worker unasked');
        assert.equal(emitterOf({ worker: true }), 'alone');
        onPage(()=>{
            for (const emitRust of [false, true, 'counted', 'alone'])
            {
                assert.equal(emitterOf({ emitRust, worker: false }), emitRust);
            }
            assert.equal(/** @type {any} */ (withEmitter({}, true)).config.emitRust, false, 'a stretch');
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
        assert.deepEqual(withEmitter(undefined), { config: { emitRust: 'alone', worker: 'here' } });
        assert.equal(emitterOf({ worker: false }), false);
        assert.equal(emitterOf({ emitRust: false }), false);
        assert.equal(emitterOf({ translateFirst: true }), false);
    }
    finally
    {
        emitByRustHere(false);
    }
});

test('what a starter makes over the run\'s memory leaves the run\'s translator as named', ()=>{
    const link = /** @type {any} */ ({ bell: { memory: 'bell' } });
    const run = /** @type {any} */ ({ memory: { buffer: new SharedArrayBuffer(64) },
        place: ()=>16 });
    const asked = { cork: withEmitter({ moduleUrl: 'here', config: { worker: true, slots: 3 } }) };
    for (const concurrency of [1, 2, 4])
    {
        const { cork, pacing } = /** @type {any} */ (withStarters(/** @type {any} */ (asked),
            enginePacing({ run, link, turn: async()=>{}, concurrency, threaded: true,
                hidden: ()=>false })));
        assert.ok(pacing);
        assert.equal(cork.moduleUrl, 'here');
        const { doorbell, ...rest } = cork.config;
        assert.deepEqual(rest, { worker: true, slots: 3, emitRust: 'alone' });
        assert.equal(doorbell?.bell, concurrency > 1 ? 'bell' : undefined);
    }
    assert.deepEqual(withStarters(asked, undefined), asked);
});
