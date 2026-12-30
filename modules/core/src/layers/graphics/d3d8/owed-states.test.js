/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settlingFirst } from './owed-states.js';
import { createDirect3D8 } from './device.js';
import { D3D8_COMMANDS } from './commands.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { commandSlot as commandSlot9 } from '../d3d9/commands.js';
import { deviceRooms } from '../../cache/testing.fixture.js';

const D3D_OK = 0;
const [X8R8G8B8, A8R8G8B8] = [22, 21];
const MANAGED = 1;

/**
 * A device that only records, a texture of it, and runs of the ring made on it.
 * @param {8 | 9} version
 */
const recording = version=>{
    const [factory, slotOf] = version === 9 ? [createDirect3D9, commandSlot9]
        : [createDirect3D8, D3D8_COMMANDS.commandSlot];
    const made = /** @type {any} */ ({});
    assert.equal(factory(/** @type {any} */ ({ ...deviceRooms(), renderedElsewhere: true,
        drawsFrom: ()=>{} })).CreateDevice({ swapEffect: 1, backBufferCount: 1, windowed: true,
        backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: X8R8G8B8 }, made), D3D_OK);
    const { device } = made;
    const texture = ()=>{
        const out = /** @type {any} */ ({});
        assert.equal(device.CreateTexture(4, 4, 1, 0, A8R8G8B8, MANAGED, out), D3D_OK);
        return out.texture;
    };
    /** @param {[string, ...number[]][]} calls @param {any[]} [objects] */
    const run = (calls, objects = [])=>{
        const words = calls.flatMap(([name, ...args])=>
            [slotOf(name), 8 + args.length * 4, ...args]);
        assert.equal(device.commands(new Uint8Array(Uint32Array.from(words).buffer), objects),
            calls.length);
    };
    return { device, texture, run };
};

for (const version of /** @type {const} */ ([8, 9]))
{
    test(`Direct3D ${version}: a texture a run binds outlives the program's last Release`, ()=>{
        const { device, texture, run } = recording(version);
        const [first, second] = [texture(), texture()];
        run([['SetTexture', 0, 1], ['SetTexture', 0, 2], ['SetTexture', 3, 1]],
            [first, second, first]);
        first.release();
        second.release();
        assert.deepEqual([first.destroyed, second.destroyed], [false, false], 'both bound');
        run([['SetTexture', 0, 0]], [null]);
        assert.deepEqual([first.destroyed, second.destroyed], [false, true]);
        run([['SetTexture', 3, 1], ['SetTexture', 3, 0]], [first, null]);
        assert.equal(first.destroyed, true, 'the last of a stage is what stands');
        device.release();
    });

    test(`Direct3D ${version}: a state is asked of the ring's order, whatever came after`, ()=>{
        const { device, run } = recording(version);
        const CULLMODE = 22;
        const FILLMODE = 8;
        run([['SetRenderState', CULLMODE, 1], ['SetRenderState', FILLMODE, 2],
            ['SetRenderState', CULLMODE, 2]]);
        const held = /** @type {any} */ ({});
        device.GetRenderState(CULLMODE, held);
        assert.equal(held.value, 2);
        device.SetRenderState(CULLMODE, 3);
        run([['SetTextureStageState', 0, 1, 4]]);
        device.GetRenderState(CULLMODE, held);
        assert.equal(held.value, 3, 'one owed before is not made again over it');
        device.GetRenderState(FILLMODE, held);
        assert.equal(held.value, 2);
        device.release();
    });
}

test('recorded methods settle once before forwarding their receiver and all arguments', ()=>{
    /** @type {any[]} */
    const events = [];
    const key = {};
    const device = {
        inspect(/** @type {any[]} */ ...args){
            assert.equal(this, device);
            events.push(args);
            return key;
        },
        commands(){ events.push('commands'); },
        release(){ events.push('release'); },
    };
    const own = settlingFirst(device, ()=>events.push('settled'));
    const inputs = [key, undefined, null, 3.25, 1, 0, true, 'x'];
    assert.equal(device.inspect(), key);
    assert.equal(device.inspect(...inputs), key);
    device.commands();
    device.release();
    assert.deepEqual(events, ['settled', [], 'settled', inputs, 'commands', 'release']);
    assert.equal(own.inspect.call(device, key), key);
    assert.deepEqual(events.at(-1), [key]);
});
