/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a table of character types makes where it is made: at a program's start, once, by code V8
 * has not compiled. A string a character and an iterator of the exceptions' list a character were
 * 100 MB so, and next to nothing in warm code. A file of its own, as the flags are the process's.
 */

import { setFlagsFromString } from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesAllocatedBy } from '../../graphics/opengl/allocation.fixture.js';
import { CT_CTYPE1, stringTypes } from './string-types.js';

setFlagsFromString('--no-opt');
setFlagsFromString('--no-maglev');
setFlagsFromString('--no-sparkplug');

test('a table is made with nothing for each character, by code not compiled yet', async()=>{
    const tables = { table: (/** @type {string} */ name, /** @type {any} */ type,
        /** @type {() => Uint16Array} */ make)=>(
        { read: (/** @type {(table: Uint16Array) => any} */ use)=>use(make()) }) };
    const fresh = stringTypes(/** @type {any} */ (tables));
    const made = await bytesAllocatedBy(()=>fresh(CT_CTYPE1, 'a'), { interval: 4096 });
    assert.ok(made < 2e6, `${made} bytes`);
});
