/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exactSlotOf } from './diff-handlers.mjs';
import { standInObject, watched } from './method-tables.mjs';

test('a method is told of where its table is written, and nothing else is', ()=>{
    const text = 'const t = [{ sig: \'HRESULT F(int a)\', name: \'F\', invoke: (o, [a])=>a },\n'
        + '    { name: \'G\', invoke }, { sig: \'int H(void)\', handler: ()=>1 }];';
    const marked = watched(text);
    assert.equal(marked.match(/methodMade/g)?.length, 1);
    assert.equal(marked.replace('globalThis.methodMade(import.meta.url, ', '')
        .replace('=>a })', '=>a }'), text);
});

test('the stand-in writes down what is done to it, a sign being no difference', ()=>{
    /** @type {string[]} */
    const trace = [];
    const object = standInObject(trace);
    object.state.list.set(-1, 0x1_00000002, 'x');
    object.level = 5;
    assert.equal(+object.anything.at.all, 7);
    assert.deepEqual(trace, ['.state.list.set(4294967295, 4294967298, string)', '.level = 5']);
});

test('an exact slot has above its value what a compiler leaves', ()=>{
    // The dword drawn is 0xffffffff: the eleventh of thirteen.
    const next = ()=>10.5 / 13;
    assert.deepEqual(exactSlotOf(next, 'u16'), { low: 0xffff, high: 0 });
    assert.deepEqual(exactSlotOf(next, 'i16'), { low: 0xffffffff, high: 0xffffffff });
    assert.deepEqual(exactSlotOf(next, 'u32'), { low: 0xffffffff, high: 0 });
    assert.deepEqual(exactSlotOf(next, 'dword'), { low: 0xffffffff, high: 0xffffffff });
});
