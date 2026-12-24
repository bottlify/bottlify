/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWindowDirectory } from '../layers/win32/user32/directory.js';
import {
    baseOf, compositionPlan, visibleProcess,
} from '../layers/graphics/webgpu/internal/compose.js';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { PLACED_WINDOWS, placeWindows, windowsReader } from './placed-windows.js';

/** @param {number} state @returns {(n: number) => number} the next whole number below n */
const random = state=>n=>{
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    return (state >>> 16) % n;
};

/** A run's memory with the one place this asks for. */
const runOf = ()=>({ memory: new SharedArrayBuffer(65536), place: ()=>64 });

/** @param {number} hwnd @param {number} processId @param {any} [fields] */
const state = (hwnd, processId, fields = {})=>({
    hwnd, processId, threadId: 4, parent: 0, owner: 0, className: 'Test', title: '', style: 0,
    exStyle: 0, rect: { left: 0, top: 0, right: 10, bottom: 10 },
    client: { left: 0, top: 0, right: 10, bottom: 10 }, visible: true, enabled: true,
    minimized: false, maximized: false, topmost: false, region: null, ...fields,
});

/** Everything a screen makes of the windows. @param {any} windows @param {number | null} foreground */
const screenOf = (windows, foreground)=>{
    const layers = new Map([3, 1, 2].map(id=>[id, { width: 60 + id, height: 50 - id }]));
    const base = /** @type {number} */ (baseOf(windows, layers, foreground));
    return { showing: visibleProcess(windows), base,
        plan: compositionPlan({ windows, layers, base, screen: { width: 62, height: 48 } }) };
};

test('a screen laid out by the table is the one laid out by the window manager', ()=>{
    const composed = { count: 0 };
    for (let seed = 1; seed <= 60; seed++)
    {
        const next = random(seed);
        const directory = createWindowDirectory({ placed: placeWindows(runOf()) });
        const { manager } = directory;
        const other = windowsReader(/** @type {any} */ (directory.placed));
        for (let step = 0; step < 80; step++)
        {
            const hwnd = 1 + next(9);
            const left = next(70) - 10;
            const top = next(60) - 10;
            [
                ()=>manager.publish(state(hwnd, 1 + hwnd % 3, {
                    rect: { left, top, right: left + next(40), bottom: top + next(40) },
                    visible: next(4) > 0, topmost: next(5) === 0,
                    parent: next(5) === 0 && manager.get(1) && hwnd !== 1 ? 1 : 0,
                    owner: next(5) === 0 && hwnd > 1 ? hwnd - 1 : 0 })),
                ()=>manager.publish(state(hwnd, 1 + hwnd % 3, { visible: next(2) === 0 })),
                ()=>manager.remove(hwnd),
                ()=>manager.raise(hwnd),
                ()=>manager.lower(hwnd),
                ()=>manager.insertAfter(hwnd, 1 + next(9)),
                ()=>manager.setForeground(next(4) === 0 || !manager.get(hwnd) ? 0 : hwnd),
                ()=>manager.setFocus(manager.get(hwnd) ? hwnd : 0),
                ()=>next(6) === 0 && manager.removeProcess(1 + next(3)),
            ][next(9)]();
            const foreground = manager.get(manager.foreground())?.processId ?? null;
            const wanted = screenOf(manager.stack, foreground);
            assert.deepEqual(screenOf(other.windows(), other.foreground()), wanted,
                `seed ${seed}, step ${step}`);
            composed.count += Number(wanted.showing === -1);
        }
    }
    assert.ok(composed.count > 1000, `only ${composed.count} screens had several processes`);
});

test('of more windows than the table holds the topmost are in it, and that is said once', ()=>{
    /** @type {string[]} */
    const losses = [];
    const directory = createWindowDirectory({ placed: placeWindows(runOf()),
        onLoss: detail=>losses.push(detail) });
    for (let hwnd = 1; hwnd <= PLACED_WINDOWS + 3; hwnd++)
    {
        directory.publish(state(hwnd, hwnd));
    }
    const windows = directory.shown.windows();
    assert.equal(windows.length, PLACED_WINDOWS);
    assert.equal(windows.at(0)?.processId, PLACED_WINDOWS + 3, 'the topmost');
    assert.equal(windows.at(PLACED_WINDOWS), undefined);
    assert.equal(losses.length, 1);
    assert.match(losses[0], /129 windows show at once/);
});

test('a look at windows that did not change makes nothing', async()=>{
    const directory = createWindowDirectory({ placed: placeWindows(runOf()) });
    for (let hwnd = 1; hwnd <= 6; hwnd++)
    {
        directory.publish(state(hwnd, hwnd % 3));
    }
    const read = ()=>visibleProcess(directory.shown.windows());
    assert.equal(read(), -1);
    const bytes = await bytesPerCall(read);
    assert.ok(bytes < 1, `${bytes} bytes a look`);
});
