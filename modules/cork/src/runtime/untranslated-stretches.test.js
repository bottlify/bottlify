/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStretches } from './untranslated-stretches.js';

test('a stretch is the slices on end that were interpreted, with what came before it', ()=>{
    const stretches = createStretches();
    stretches.event('long ago', 0);
    stretches.event('relink begins', 9990);
    // Translated but for a thousandth; then interpreted for 300 ms; then translated again.
    stretches.slice(9900, 9950, 10, 10_000, 0x1000);
    for (let at = 10_000; at < 10_300; at += 10)
    {
        stretches.slice(at, at + 10, 900, 1000, at === 10_100 ? 0x3000 : 0x2000);
        at === 10_100 && stretches.event('chunk back', 10_105);
    }
    stretches.slice(10_300, 10_310, 0, 1000, 0x1000);
    // Another, too short to be told; and one still running, after a pause of its thread.
    stretches.slice(11_000, 11_090, 1000, 1000, 0x4000);
    stretches.slice(12_000, 12_150, 1000, 1000, 0x5000);
    assert.deepEqual(stretches.report(), [
        { at: 10_000, ms: 300, interpreted: 27_000, eip: 0x2000,
            events: ['-10 relink begins', '105 chunk back'] },
        { at: 12_000, ms: 150, interpreted: 1000, eip: 0x5000,
            events: ['-2010 relink begins', '-1895 chunk back'] }]);
});

test('the longest eight are kept', ()=>{
    const stretches = createStretches();
    for (let k = 0; k < 20; k++)
    {
        stretches.slice(k * 1000, k * 1000 + 100 + k, 10, 10, k);
    }
    assert.deepEqual(stretches.report().map(({ ms })=>ms),
        [119, 118, 117, 116, 115, 114, 113, 112]);
});
