/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScreen } from './screen.js';
import { pixelMemory } from '../../../system/pixels.fixture.js';

const WIDTH = 12;
const HEIGHT = 9;

test('the screen composed is the background and each window over it, whatever one fills', ()=>{
    let seed = 11;
    const random = (/** @type {number} */ below)=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return (seed >>> 8) % below;
    };
    let filled = 0;
    for (let round = 0; round < 400; round++)
    {
        /** @type {import('./screen.js').ComposedWindow[]} */
        const windows = Array.from({ length: random(5) }, (_, index)=>{
            // As often as not a game's: the whole screen, or past its edges.
            const rect = random(2) === 0 ? { left: -random(2), top: -random(2),
                right: WIDTH + random(3), bottom: HEIGHT + random(3) }
                : { left: random(WIDTH) - 3, top: random(HEIGHT) - 3, right: 0, bottom: 0 };
            rect.right ||= rect.left + 1 + random(WIDTH);
            rect.bottom ||= rect.top + 1 + random(HEIGHT);
            // Whole, or with its middle cut away by a region.
            const middle = rect.left + ((rect.right - rect.left) >> 1);
            const shape = random(4) > 0 ? [rect]
                : [{ ...rect, right: middle }, { ...rect, left: Math.min(middle + 2, rect.right) }];
            return { hwnd: index + 1, rect, shown: random(6) > 0, shape };
        });
        // Half the rounds as a 64-bit space has it, a surface in frames apart: its view is a
        // copy of its own.
        const memory = pixelMemory();
        const bytesAt = round % 2 === 0 ? memory.bytesAt
            : (/** @type {number} */ at, /** @type {number} */ length)=>
                memory.bytesAt(at, length).slice();
        const screen = createScreen({ size: ()=>({ width: WIDTH, height: HEIGHT }),
            ...memory, bytesAt,
            windows: ()=>windows });
        const expected = new Uint32Array(WIDTH * HEIGHT);
        const background = /** @type {any} */ (screen.background());
        expected.forEach((_, at)=>background.surface.write(at % WIDTH, Math.floor(at / WIDTH),
            expected[at] = 0x100 + at));
        for (const { hwnd, rect, shown, shape } of windows)
        {
            const held = /** @type {any} */ (screen.windowSurface(hwnd, rect));
            for (let y = rect.top; y < rect.bottom; y++)
            {
                for (let x = rect.left; x < rect.right; x++)
                {
                    const colour = (hwnd << 16) + ((y + 8) << 8) + x + 8;
                    held.surface.write(x - rect.left, y - rect.top, colour);
                    if (shown && x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT && shape.some(
                        one=>x >= one.left && x < one.right && y >= one.top && y < one.bottom))
                    {
                        expected[y * WIDTH + x] = colour;
                    }
                }
            }
            filled += shown && shape.length === 1 && rect.left <= 0 && rect.top <= 0
                && rect.right >= WIDTH && rect.bottom >= HEIGHT ? 1 : 0;
        }
        const { surface } = /** @type {any} */ (screen.compose());
        assert.deepEqual(Array.from(expected, (_, at)=>surface.read(at % WIDTH,
            Math.floor(at / WIDTH))), [...expected], `round ${round}`);
    }
    assert.ok(filled > 100, 'a window that fills the screen was met often');
});
