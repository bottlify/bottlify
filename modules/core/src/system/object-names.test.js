/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunNames } from './object-names.js';
import { random } from '../../../../tools/fixtures/width-program.mjs';

test('an object is found by what names it as a walk of the table finds it', ()=>{
    const names = new RunNames();
    const next = random(7);
    const objects = Array.from({ length: 6 }, (_, at)=>({ at }));
    for (let step = 0; step < 4000; step++)
    {
        const name = `n${next(12)}`;
        next(3) === 0 ? names.delete(name)
            : names.set(name, { kind: 'event', object: objects[next(objects.length)], refs: 0 });
        for (const object of objects)
        {
            assert.equal(names.of(object),
                [...names.values()].find(entry=>entry.object === object) ?? null);
        }
    }
    names.clear();
    assert.deepEqual(objects.map(object=>names.of(object)), objects.map(()=>null));
});
