/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topLoops } from './check-top-loops.mjs';

test('every kind of loop that runs with the file is found, by the line of the outermost', ()=>{
    const text = `for (let i = 0; i < 2; i++) { for (;;) break; }
const a = [];
for (const b of a);
for (const c in a);
while (a.length) a.pop();
do a.pop(); while (a.length);
if (a) { for (;;) break; }
{ while (false); }
each: for (;;) break each;
export default 1;`;
    assert.deepEqual(topLoops(text), [1, 3, 4, 5, 6, 7, 8, 9]);
});

test('a loop a function, a method or a class runs is not one', ()=>{
    assert.deepEqual(topLoops(`function table(){ for (;;) break; }
table();
const f = ()=>{ while (false); };
const o = { m(){ for (;;) break; } };
export class A { static { for (;;) break; } b = ()=>{ for (;;) break; }; c(){ for (;;) break; } }
const made = (()=>{ for (;;) return 1; })();`), []);
});
