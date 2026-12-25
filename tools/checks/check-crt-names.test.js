/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lacking } from './check-crt-names.mjs';

test('a name a runtime lacks is told, with the width where one alone lacks it', ()=>{
    const runtime = { both: ['abs atoll', 'erf'], i386: ['_CIacos'], x64: ['acosf'], absent: [] };
    const all = new Set(['abs', 'atoll', 'erf', '_CIacos', 'acosf']);
    assert.deepEqual(lacking(runtime, { i386: all, x64: all }), []);
    assert.deepEqual(lacking(runtime, { i386: new Set(['abs', '_CIacos']),
        x64: new Set(['abs', 'atoll']) }), ['acosf (x64)', 'atoll (i386)', 'erf']);
});
