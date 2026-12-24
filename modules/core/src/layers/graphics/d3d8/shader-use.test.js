/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShaderUse } from './shader-use.js';

test('a shader is counted drawn once, its texts each, and its wait by its first', ()=>{
    let clock = 0;
    const use = createShaderUse(()=>clock);
    const early = { madeAt: 0 };
    const late = { madeAt: 4950 };
    clock = 5000;
    use.translated('pixel', early, 'plain');
    use.translated('pixel', late, 'plain');
    clock = 9000;
    use.translated('pixel', early, 'fog');
    use.translated('pixel', early, 'srgb');
    use.translated('vertex', {}, 'a');
    const { pixel, vertex } = use.report();
    assert.deepEqual(pixel, { drawn: 2, texts: 4, most: 3, firstKinds: 1,
        first: [['plain', 2]], leadMs: 5000, within100: 1 });
    assert.equal(vertex.leadMs, null, 'made at a time nobody noted: not measured');
});
