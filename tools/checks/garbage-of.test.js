/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { partLines, scenesOf } from './garbage-of.mjs';

test('the scenes of a part are those whose list names it, all where none does', ()=>{
    const list = (/** @type {string} */ site)=>({ engine: { sites: { [site]: 1 }, numbers: 0 } });
    const lists = { gl: list('a layers/graphics/gl.js'), load: list('b layers/filesystem/f.js') };
    assert.deepEqual(scenesOf('filesystem', lists), ['load']);
    assert.deepEqual(scenesOf('layers/audio', lists), ['gl', 'load']);
});

test('a part is told its every site, the largest first, beside what the thread makes', ()=>{
    const window = { steps: 2, sites: [{ site: 'small a/x.js:1', bytes: 2, samples: 1 },
        { site: 'big a/x.js:5', bytes: 20, samples: 9 }, { site: 'far b/y.js:7', bytes: 40,
            samples: 9 }] };
    assert.deepEqual(partLines('gl', 'a/', { objects: { engine: [window, window, window] } }), [
        'gl, engine, objects: 11.0 of 31.0 bytes a step',
        '        10.0  big a/x.js:5', '         1.0  small a/x.js:1']);
    assert.deepEqual(partLines('gl', 'c/', { objects: { engine: [window] } }), []);
});
