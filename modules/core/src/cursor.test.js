/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunCursor, visibleCursor } from './cursor.js';

test('an exclusive DirectInput mouse hides the system cursor and not a device\'s', ()=>{
    // Titan Quest holds the mouse exclusively and shows its cursor through
    // IDirect3DDevice9::ShowCursor: on Windows it is on screen throughout.
    const system = { shown: true, name: 'arrow' };
    const device = { shown: true, name: 'sword' };
    assert.equal(visibleCursor(system, null, false), system);
    assert.equal(visibleCursor(system, null, true).shown, false, 'the system cursor, held');
    assert.equal(visibleCursor(system, device, true), device, 'the device cursor, held or not');
});

test('a device that set its cursor and hides it leaves no cursor, not the system arrow', ()=>{
    // Hiding the device cursor is SetCursor(NULL) on Windows: Titan Quest
    // hides it while its menu builds, and the arrow must not show through.
    const hidden = visibleCursor({ shown: true, name: 'arrow' }, { shown: false, name: 'sword' },
        false);
    assert.equal(hidden.shown, false);
});

test('a process that ends gives the page the cursor of the last one still standing', ()=>{
    /** @type {any[]} */
    const told = [];
    const cursors = createRunCursor(cursor=>told.push(cursor));
    const hidden = { shown: false };
    const sword = { shown: true, bgra: new Uint8Array(4) };
    cursors.report(1, sword);
    cursors.report(2, hidden);
    cursors.report(3, { shown: true });
    cursors.ended(2);
    assert.equal(told.length, 3, 'not the one on the page: nothing changes');
    cursors.ended(3);
    assert.equal(told.at(-1), sword);
    cursors.ended(1);
    assert.deepEqual(told.at(-1), { shown: true }, 'none left: the page\'s own');
    cursors.ended(1);
    cursors.report(4, { shown: true });
    cursors.ended(4);
    assert.equal(told.length, 6, 'the page\'s own put back by a process is not told again');
});

test('a worker leaves the end of its last process to the run', ()=>{
    /** @type {any[]} */
    const told = [];
    const cursors = createRunCursor(cursor=>told.push(cursor), false);
    cursors.report(1, { shown: false });
    cursors.ended(1);
    assert.equal(told.length, 1);
});
