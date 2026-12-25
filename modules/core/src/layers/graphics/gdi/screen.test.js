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
        // Half the rounds as a 64-bit space has it, some surfaces in frames apart.
        const { allocate, memory } = pixelMemory();
        const apart = (/** @type {number} */ at)=>round % 2 === 1 && (at >>> 4) % 3 !== 0;
        const screen = createScreen({ size: ()=>({ width: WIDTH, height: HEIGHT }),
            allocate, memory: { ...memory, contiguous: (at, length)=>(apart(at) ? null
                : memory.contiguous(at, length)) },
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

test('surfaces made before and after the memory grew are composed by words once more', t=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    let next = 64;
    const made = { views: 0 };
    const windows = [{ hwnd: 1, rect: { left: 2, top: 1, right: 9, bottom: 7 }, shown: true,
        shape: [{ left: 2, top: 1, right: 9, bottom: 7 }] }];
    const screen = createScreen({ size: ()=>({ width: WIDTH, height: HEIGHT }),
        allocate: bytes=>(next += bytes) - bytes,
        memory: { ...pixelMemory().memory, contiguous(at, length){
            made.views++;
            return new Uint8Array(memory.buffer, at, length);
        } },
        windows: ()=>windows });
    screen.background();
    const window = /** @type {any} */ (screen.windowSurface(1, windows[0].rect)).surface;
    memory.grow(1);
    const rows = t.mock.method(Object.getPrototypeOf(Uint8Array.prototype), 'set');
    window.write(0, 0, 0x123456);
    const shown = /** @type {any} */ (screen.compose()).surface;
    assert.equal(shown.read(2, 1), 0x123456, 'what was drawn through the view of before');
    assert.equal(rows.mock.callCount(), 0, 'no view a row');
    const { views } = made;
    screen.invalidate();
    screen.compose();
    assert.equal(made.views, views, 'and none taken again');
});

test('contexts of one place on a window draw through one view, made anew where the place, the size'
    + ' or the memory is another', ()=>{
    const { allocate, memory } = pixelMemory();
    const owner = { hwnd: 7, rect: { left: 2, top: 1, right: 12, bottom: 9 } };
    const screen = createScreen({ size: ()=>({ width: WIDTH, height: HEIGHT }), allocate, memory,
        surfaceOf: ()=>owner, windows: ()=>[] });
    const at = (/** @type {any} */ bounds)=>/** @type {any} */ (
        screen.surfaceFor({ window: 7, bounds }));
    const client = { left: 3, top: 3, right: 11, bottom: 8 };
    const first = at({ ...client });
    assert.ok(at({ ...client }) === first && first.stands());
    first.write(1, 1, 0x123456);
    const wider = at({ ...client, right: 12 });
    assert.ok(wider !== first && wider.width === first.width + 1);
    assert.equal(wider.read(1, 1), 0x123456);
    assert.equal(at({ ...client, left: 4 }).read(0, 1), 0x123456);
    // Moved, the window keeps its pixels and the context its place on it.
    const before = at({ ...client });
    owner.rect = { left: 12, top: 1, right: 22, bottom: 9 };
    assert.ok(at({ left: 13, top: 3, right: 21, bottom: 8 }) === before);
    owner.rect = { left: 12, top: 1, right: 24, bottom: 9 };
    const resized = at({ left: 13, top: 3, right: 21, bottom: 8 });
    assert.ok(resized !== before && !before.stands() && before.bytes.length === 0);
    assert.equal(resized.read(1, 1), 0x123456);
});
