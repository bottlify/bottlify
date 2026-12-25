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
    // All a class is but its procedure, whatever a control comes to say of itself.
    assert.deepEqual(made.map(each=>Object.fromEntries(
        Object.entries(each).filter(([field])=>field !== 'procedure'))), COMMON_CONTROL_CLASSES);
});

test('a control is made at the first message of a window of its class, and no other with it', ()=>{
    /** @type {any} */
    const anything = new Proxy(()=>{}, { get: ()=>anything, apply: ()=>anything });
    let asked = 0;
    /** What each control takes its host apart for, as it is made. @type {any} */
    const host = new Proxy({}, { get: ()=>{
        asked++;
        return anything;
    } });
    const [first] = createCommonControls(host, anything, anything, anything);
    assert.equal(asked, 0);
    try
    {
        first.procedure(anything, anything);
    }
    catch {
        // What it makes of such a message is no matter here.
    }
    assert.ok(asked > 0);
});
