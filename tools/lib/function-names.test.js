/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { functionsOf } from './function-names.mjs';

test('a function goes by its own name, what it is given to, or the named one it is in', ()=>{
    const text = `function own(){ return ()=>[1].map(one=>one); }
        const given = ()=>0; let later; later = ()=>0; at.field = ()=>0;
        const table = { key: ()=>0, method(){}, 'a word': ()=>0,
            ReadFile: { handler: ()=>0 } }; [2].map(one=>one);
        const made = through(()=>0); export const all = ()=>({ told(){} });`;
    assert.deepEqual([...functionsOf(text).values()], ['own', '(anonymous) in own',
        '(anonymous) in own', 'given', 'later', 'field', 'table.key', 'table.method',
        'table.a word', 'ReadFile.handler', '(anonymous)', '(anonymous) in made', 'all',
        'told']);
});
