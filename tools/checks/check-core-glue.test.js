/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeLines, compare } from './check-core-glue.mjs';

test('lines with code are counted, comments and blank ones are not', ()=>{
    assert.equal(codeLines('/** What. */\n\nconst a = 1; // why\n/* b\n c */ call(\n    a);\n'), 3);
    assert.equal(codeLines('const text = `one\ntwo\nthree`;\n'), 3, 'a text over lines is code');
});

test('a core with a line more than its number is said, and one of which nothing was reached', ()=>{
    assert.deepEqual(compare({ one: 11, two: 5, three: 0 }, { one: 10, two: 5, three: 7 }).said,
        ['one: 11 lines, 10 allowed', 'three: no line reached, so nothing is held']);
});

test('the numbers come down with the code and never go up', ()=>{
    assert.deepEqual(compare({ one: 7 }, { one: 10 }), { said: [], kept: { one: 7 } });
    assert.deepEqual(compare({ one: 12 }, { one: 10 }).kept, { one: 10 });
});
