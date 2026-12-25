/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPresentWindows, createPresentedWindow } from './present-window.js';

for (const [how, end] of /** @type {const} */ ([['released', 'counter'], ['deleted', 'itself']]))
{
    test(`a window is its picture's for as long as what drew it is there: one ${how}`, ()=>{
        const record = createPresentedWindow();
        assert.equal(record.read(), null);
        const maker = end === 'counter' ? { counter: { destroyed: false } } : { destroyed: false };
        const other = { destroyed: false };
        record.shownIn(5, false, other);
        record.shownIn(7, true, maker);
        const seen = record.read();
        assert.deepEqual(seen, { window: 7, fullscreen: true });
        other.destroyed = true;
        assert.deepEqual(record.read(), seen, 'what drew the picture before is nothing to it');
        Object.assign(maker, end === 'counter' ? { counter: { destroyed: true } }
            : { destroyed: true });
        assert.equal(record.read(), null);
        record.shownIn(7, false, { destroyed: false });
        record.clear();
        assert.equal(record.read(), null);
        record.shownIn(7, false);
        assert.deepEqual(record.read(), { window: 7, fullscreen: false }, 'one nobody names stays');
    });
}

test('each API\'s presents come to the one record with their maker, those into no shown window not',
    ()=>{
        /** @type {any[]} */
        const told = [];
        const shows = createPresentWindows({ api: 'Direct3D 9', windowShown: window=>window !== 3,
            shownIn: (...one)=>told.push(one) });
        const chain = {};
        assert.equal(shows(3, false, chain), false);
        assert.equal(shows(4, false, chain), true);
        assert.deepEqual(told, [[4, false, chain]]);
    });
