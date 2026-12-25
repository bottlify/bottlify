/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Numbers, Part } from './part.js';

/** @param {...number} list */
const numbers = (...list)=>{
    const made = new Numbers();
    list.forEach(one=>made.put(one));
    return made;
};

test('a part stands for the numbers it was taken at, all of them and no more', ()=>{
    const counts = { kept: 0, found: 0 };
    const part = new Part(counts);
    assert.equal(part.stands(numbers()), false);
    assert.equal(part.stands(numbers(1, 2)), false, 'it holds nothing yet');
    const answer = {};
    part.take(numbers(1, 2), answer);
    assert.equal(part.stands(numbers(1, 2)), true, 'numbers past the count are not looked at');
    assert.equal(part.stands(numbers(1, 3)), false);
    assert.equal(part.stands(numbers(1, 2, 9)), false, 'nor are more the same');
    assert.equal(part.stands(numbers(1)), false);
    assert.equal(part.answer, answer);
    assert.deepEqual(counts, { kept: 1, found: 5 });
});

test('a part\'s own mark is raised where its answer is another, not where it is found again', ()=>{
    const part = new Part({ kept: 0, found: 0 });
    const [one, two] = [{}, {}];
    part.take(numbers(1), one);
    const at = part.version;
    part.take(numbers(2), one);
    assert.equal(part.version, at, 'other numbers, the same answer');
    part.take(numbers(3), two);
    assert.notEqual(part.version, at);
});

test('a part takes more numbers than it had room for', ()=>{
    const part = new Part({ kept: 0, found: 0 });
    const many = Array.from({ length: 200 }, (_, k)=>k);
    part.take(numbers(...many), {});
    assert.equal(part.stands(numbers(...many)), true);
    assert.equal(part.stands(numbers(...many.slice(0, 199), 0)), false);
});

test('a part told to keep nothing never stands', ()=>{
    const part = new Part({ kept: 0, found: 0 }, false);
    part.take(numbers(1), {});
    assert.equal(part.stands(numbers(1)), false);
});

test('a number that is no whole one is told apart by all its bits', ()=>{
    const [one, other] = [new Numbers(), new Numbers()];
    one.putFraction(0.5);
    other.putFraction(0.25);
    assert.notEqual(one.words[0], other.words[0]);
    other.count = 0;
    other.putFraction(0.5);
    assert.equal(one.words[0], other.words[0]);
});
