/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleModules } from './core.js';

/**
 * A stub module recording its calls into `log`.
 *
 * @param {string} name
 * @param {string[]} log
 * @param {{ createError?: Error | null, disposeError?: Error | null,
 *        requires?: string[] }} [options]
 * @returns {import("./system/contract.js").BottlifyModule}
 */
function stub(name, log, { createError = null, disposeError = null, requires = [] } = {}){
    return {
        name, version: '1.0.0', requires,
        async create(){
            log.push(`create ${name}`);
            if (createError)
            {
                throw createError;
            }
            return {};
        },
        diagnostics(){ return { name, version: '1.0.0', status: 'ready' }; },
        async dispose(){
            log.push(`dispose ${name}`);
            if (disposeError)
            {
                throw disposeError;
            }
        },
    };
}

/**
 * @param {string[]} log
 * @param {Record<string, any>} [options]
 */
const chain = (log, options = {})=>[
    stub('a', log, options.a),
    stub('b', log, { requires: ['a'], ...options.b }),
    stub('c', log, { requires: ['b'], ...options.c }),
];

test('a create that throws disposes the modules before it, in reverse', async()=>{
    /** @type {string[]} */
    const log = [];
    const boom = new Error('create c');
    await assert.rejects(
        assembleModules({}, chain(log,
            { c: { createError: boom, disposeError: new Error('x') } })),
        error=>error === boom);
    assert.deepEqual(log, ['create a', 'create b', 'create c', 'dispose b', 'dispose a']);
});

test('the creation error survives a dispose that throws during the rollback', async()=>{
    /** @type {string[]} */
    const log = [];
    const boom = new Error('create c');
    await assert.rejects(
        assembleModules({}, chain(log,
            { b: { disposeError: new Error('dispose b') }, c: { createError: boom } })),
        error=>error === boom);
    assert.deepEqual(log.slice(-2), ['dispose b', 'dispose a']);
});

test('a dispose that throws leaves the others disposed and rejects with every cause', async()=>{
    /** @type {string[]} */
    const log = [];
    const eb = new Error('dispose b');
    const ec = new Error('dispose c');
    const core = await assembleModules({}, chain(log,
        { b: { disposeError: eb }, c: { disposeError: ec } }));
    log.length = 0;
    const first = core.dispose();
    assert.equal(core.dispose(), first);
    await assert.rejects(first, error=>error instanceof AggregateError
        && error.errors.length === 2 && error.errors[0] === ec && error.errors[1] === eb
        && error.message === '2 modules failed to dispose: c (dispose c); b (dispose b)');
    assert.deepEqual(log, ['dispose c', 'dispose b', 'dispose a']);
});

test('a layer whose table wants what is not in memory says so, the others are whole', async()=>{
    const wants = Object.assign(new Error('0x1000 is not in memory'), { name: 'NotInMemory' });
    const modules = chain([]);
    modules[1].diagnostics = ()=>{
        throw wants;
    };
    modules[2].diagnostics = ()=>/** @type {any} */ ({ name: 'c', status: 'ready',
        metrics: { count: 3 } });
    const core = await assembleModules({}, modules);
    const tables = core.diagnostics();
    assert.deepEqual(tables.map(({ name, issues })=>[name, issues]),
        [['a', undefined], ['b', [`not read: ${wants.message}`]], ['c', undefined]]);
    assert.equal(tables[2].metrics?.count, 3);
    // One figure of a layer that wants it is left out by its name, whether the layer counts it or
    // walks for it, and its others are told.
    modules[1].diagnostics = ()=>/** @type {any} */ ({ name: 'b', status: 'ready', metrics: {
        held: 5, get locks(){
            throw wants;
        } }, whole: ()=>({ windows: 2, get pipes(){
        throw wants;
    } }) });
    const [, told] = core.diagnostics(null, true);
    assert.deepEqual([told.metrics, told.issues], [{ held: 5, windows: 2 },
        [`pipes: not read: ${wants.message}`, `locks: not read: ${wants.message}`]]);
    // A page a full disk never gave back is as little there.
    const lost = Object.assign(new Error('no page at 0x1000'), { code: 'GUEST_ACCESS',
        inPage: 0xc0000185 });
    modules[1].diagnostics = ()=>/** @type {any} */ ({ name: 'b', status: 'ready', metrics: {
        held: 5, get heap(){
            throw lost;
        } } });
    assert.deepEqual([core.diagnostics()[1].metrics, core.diagnostics()[1].issues],
        [{ held: 5 }, [`heap: not read: ${lost.message}`]]);
    modules[1].diagnostics = ()=>{
        throw Object.assign(new Error('no page at 0x0'), { code: 'GUEST_ACCESS' });
    };
    assert.throws(()=>core.diagnostics(), /no page/, 'an address of ours that is none');
    modules[1].diagnostics = ()=>{
        throw new TypeError('a mistake of ours');
    };
    assert.throws(()=>core.diagnostics(), TypeError, 'any other failure is one');
});
