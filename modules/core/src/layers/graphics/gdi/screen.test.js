/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScreen } from './screen.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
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

/**
 * Two windows composed over a background, the second's surface past the memory's first length:
 * the low ones are seen through `low` for good, as a view is through the shortest buffer in use.
 * The bytes a frame makes, and the views taken for it.
 *
 * @param {boolean} apart  whether that is another buffer than the high one's
 */
const composed = async apart=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
    const short = memory.buffer;
    memory.grow(4);
    const long = memory.buffer;
    let next = 64;
    let views = 0;
    const windows = [1, 2].map(hwnd=>({ hwnd, shown: true,
        rect: { left: hwnd, top: 1, right: hwnd + 7, bottom: 7 },
        shape: [{ left: hwnd, top: 1, right: hwnd + 7, bottom: 7 }] }));
    const screen = createScreen({ size: ()=>({ width: WIDTH, height: HEIGHT }),
        allocate: bytes=>(next += bytes) - bytes,
        memory: { ...pixelMemory().memory, contiguous(at, length){
            views++;
            return new Uint8Array(apart && at + length <= short.byteLength ? short : long, at,
                length);
        } },
        windows: ()=>windows });
    screen.background();
    const low = /** @type {any} */ (screen.windowSurface(1, windows[0].rect)).surface;
    next = short.byteLength + 64;
    const high = /** @type {any} */ (screen.windowSurface(2, windows[1].rect)).surface;
    assert.equal(low.bytes.buffer !== high.bytes.buffer, apart);
    const compose = ()=>{
        screen.invalidate();
        return /** @type {any} */ (screen.compose()).surface;
    };
    low.write(0, 0, 0x123456);
    high.write(3, 2, 0x654321);
    const shown = compose();
    assert.deepEqual([shown.read(1, 1), shown.read(5, 3)], [0x123456, 0x654321]);
    const before = views;
    const made = await bytesPerCall(compose);
    return { made, taken: views - before };
};

test('surfaces whose views lie over different buffers of the memory are composed whole, with no'
    + ' view made', async()=>{
    const one = await composed(false);
    const apart = await composed(true);
    assert.deepEqual([one.taken, apart.taken], [0, 0], 'no view taken');
    assert.ok(apart.made < one.made + 300, `${apart.made} bytes a frame, over one ${one.made}`);
});
