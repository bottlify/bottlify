/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFonts } from './font.js';
import { guestOver } from '../common/guest.fixture.js';
import { argumentPlan, typedArguments } from '../../bridge/internal/arguments.js';
import { shapeOf } from '../../../system/signature.js';

const BASE = 0x140000000;
const DT_CALCRECT = 0x400;

test('DrawText measures a text and answers its rectangle past 4 GiB, in either text', async()=>{
    const guest = guestOver(new Uint8Array(0x1000), 8, [], 0, BASE);
    const { font } = createFonts(/** @type {any} */ ({ guest }), /** @type {any} */ ({}));
    const state = { desc: { height: 20 }, logFont: {}, glyphs: new Map(), pages: [] };
    const [TEXT, RECT] = [BASE + 0x100, BASE + 0x200];
    for (const [name, wide] of /** @type {const} */ ([['DrawTextA', false], ['DrawTextW', true]]))
    {
        const spec = /** @type {any} */ (font.methods.find(one=>
            /** @type {any} */ (one).name === name));
        guest.setText(TEXT, 'four', wide, 16);
        guest.set32s(RECT, [5, 7, 0, 0]);
        // As a 64-bit program's call reaches it: a count of -1 is an int, an address whole.
        const args = [0, TEXT % 2 ** 32, -1, RECT % 2 ** 32, DT_CALCRECT, 0xff00ff00];
        const shape = shapeOf(spec);
        typedArguments(argumentPlan(args.length, shape), args, [0, 1, 0, 1, 0, 0]);
        assert.deepEqual(args, [0, TEXT, -1, RECT, DT_CALCRECT, 0xff00ff00], name);
        assert.equal(await spec.invoke({ state }, args), 20, name);
        assert.deepEqual([0, 4, 8, 12].map(at=>guest.u32(RECT + at)), [5, 7, 45, 27], name);
    }
});
