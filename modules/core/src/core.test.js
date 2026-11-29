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
        && error.errors.length === 2 && error.errors[0] === ec && error.errors[1] === eb);
    assert.deepEqual(log, ['dispose c', 'dispose b', 'dispose a']);
});
