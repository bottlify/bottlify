/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LateAnswer } from './late-answer.js';

test('a late answer is a promise to who takes one, before it is given and after', async()=>{
    const late = new LateAnswer().begin(7);
    assert.ok(late instanceof Promise);
    /** @type {any[]} */
    const said = [];
    const all = [late.then(value=>said.push(value)), (async()=>said.push(await late))(),
        late.finally(()=>said.push('finally')), Promise.all([late])];
    await null;
    await null;
    assert.deepEqual(said, []);
    assert.equal(late.give(), false, 'somebody holds it');
    await Promise.all(all);
    assert.deepEqual(said.sort(), [7, 7, 'finally']);
    assert.equal(await late, 7);
});

test('who meets it has it in the call that gives it, and it begins again', ()=>{
    const late = new LateAnswer();
    /** @type {any[]} */
    const said = [];
    for (const value of [0, 1, 2])
    {
        late.begin(value).meet(got=>said.push(got));
        assert.throws(()=>late.meet(()=>{}), /met by one/);
        assert.equal(said.length, value);
        assert.equal(late.give(), true);
    }
    assert.deepEqual(said, [0, 1, 2]);

    /** @type {any[]} */
    const steps = [];
    late.begin(3).ahead(got=>void steps.push(`ahead ${got}`)).meet(got=>steps.push(got));
    assert.throws(()=>late.ahead(()=>{}), /one step/);
    late.give();
    assert.deepEqual(steps.splice(0), ['ahead 3', 3]);
    late.ahead(got=>void steps.push(`late ${got}`));
    assert.deepEqual(steps.splice(0), ['late 3']);
    late.begin(4).meet(got=>steps.push(got));
    late.give();
    assert.deepEqual(steps.splice(0), [4], 'no step is left of the time before');

    late.begin(5).ahead(()=>{
        throw new Error('the mirror');
    }).meet(()=>assert.fail('met'), e=>steps.push(e.message));
    assert.equal(late.give(), false);
    assert.deepEqual(steps.splice(0), ['the mirror']);
});

test('one given before anybody met it is met with its own answer, and does not begin again', ()=>{
    const late = new LateAnswer().begin(3);
    assert.equal(late.give(), false);
    let got = null;
    late.meet(value=>{
        got = value;
    });
    assert.equal(got, 3);
});
