/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The classes every process knows are the ones the controls are made for. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMON_CONTROL_CLASSES } from './classes.js';
import { createCommonControls } from './controls.js';

test('the table of classes names every control, as the control does', ()=>{
    /** @type {any} */
    const anything = new Proxy(()=>{}, { get: ()=>anything, apply: ()=>anything });
    const made = createCommonControls(anything, anything, anything, anything);
    assert.ok(made.length >= 15, `${made.length} controls`);
    assert.ok(made.every(({ procedure })=>typeof procedure === 'function'));
    assert.deepEqual(made.map(({ name, atom, background })=>(background === undefined
        ? { name, atom } : { name, atom, background })), COMMON_CONTROL_CLASSES);
});
