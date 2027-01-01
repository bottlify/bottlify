/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Body, ModuleBuilder } from '../../modules/cork/src/wasm/encoder.js';
import { functionsIn } from './wasm-functions.mjs';
import { compilerHere, RUSTC } from '../lib/rust-wasm.mjs';
import { calledBy, namesOf, oursIn, plain } from './wasm-names.mjs';

test('a module is known by what V8 calls it, and two are not one', ()=>{
    const ours = oursIn();
    const called = calledBy(ours.map(({ bytes })=>bytes));
    const at = ours.findIndex(({ name })=>/interp-run\.bytes\.js, over/.test(name));
    assert.ok(at >= 0);
    assert.match(called[at], /^[0-9a-f]{8}$/);
    assert.equal(called.filter(name=>name === called[at]).length, 1);
    assert.deepEqual(calledBy([Uint8Array.of(0, 1, 2)]), ['']);
});

test('a module\'s functions are read with their names, its imports counted', ()=>{
    const m = new ModuleBuilder();
    const type = m.type({ params: [], results: [] });
    m.importMemory('env', 'memory', { min: 1, max: 2, shared: true });
    // One nobody calls is left out of the module.
    const made = m.function(type, [], new Body().call(m.importFunction('env', 'host', type)));
    m.nameFunction(made, 'made');
    const { bodies, names, imported } = functionsIn(m.toBytes());
    assert.deepEqual([bodies.length, imported, names.get(1), names.get(0)], [1, 1, 'made',
        undefined]);
});

test('a symbol says the function\'s path', ()=>{
    assert.equal(plain('_RNvNtCsabcNanhHzZh_3run8run_step8run_loop'), 'run::run_step::run_loop');
    assert.equal(plain('_ZN3run8run_step8run_loop17h0123456789abcdefE'), 'run::run_step::run_loop');
    assert.equal(plain('turn'), 'turn');
});

test('the interpreter\'s functions are named of its sources, the code the same',
    { skip: compilerHere()?.split(' ')[1] === RUSTC ? false : `no rustc ${RUSTC} here` }, ()=>{
        const one = oursIn().find(({ name })=>/interp-run\.bytes\.js$/.test(name));
        assert.ok(one);
        const names = namesOf(one);
        assert.ok(names !== null, 'the code is the committed module\'s');
        assert.ok([...names.values()].map(plain).some(name=>name.endsWith('run_step::run_loop')));
        const other = one.bytes.slice();
        const { bodies } = functionsIn(one.bytes);
        other[bodies[20].byteOffset - one.bytes.byteOffset + 5] ^= 1;
        assert.equal(namesOf({ ...one, bytes: other }), null, 'another build\'s is named nothing');
    });
