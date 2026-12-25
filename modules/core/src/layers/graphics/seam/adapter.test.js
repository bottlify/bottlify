/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTER_GUID, cardCaps, writeCard } from './adapter.js';
import { VIDEO_CARDS, videoCard } from '../../win32/devices.js';

const MODEL3 = { vertex: { major: 3, minor: 0 }, pixel: { major: 3, minor: 0 } };
const DIRECT3D8 = { vertex: { major: 1, minor: 1 }, pixel: { major: 1, minor: 4 } };

test('a card brings its shader versions, none newer than the interface has', ()=>{
    for (const [name, major] of /** @type {[string, number][]} */ ([['sm1', 1], ['sm2', 2],
        ['sm3', 3], ['sm4', 3]]))
    {
        const caps = cardCaps(videoCard({ profile: name }), MODEL3);
        assert.equal(caps.vertexShaderVersion?.major, major, name);
        assert.equal(caps.pixelShaderVersion?.major, major, name);
        const older = cardCaps(videoCard({ profile: name }), DIRECT3D8);
        assert.deepEqual(older.vertexShaderVersion, { major: 1, minor: 1 }, name);
        assert.deepEqual(older.pixelShaderVersion, { major: 1, minor: major === 1 ? 3 : 4 }, name);
    }
    assert.deepEqual(cardCaps(videoCard({ vendor: 'nvidia' }), MODEL3), { rectangleBump: false },
        'the browser\'s card has the engine\'s own shaders, and is not taken for one of the time');
});

test('the GeForce4 takes a texbem offset into a rectangle in texels, and no other card', ()=>{
    for (const name of Object.keys(VIDEO_CARDS))
    {
        const { rectangleBump } = cardCaps(videoCard({ profile: name }), MODEL3);
        assert.equal(rectangleBump, name === 'sm1', name);
    }
});

test('an identifier has the card from its driver\'s version to the GUID, and nothing beside', ()=>{
    const block = new Uint8Array(48).fill(0xee);
    writeCard(block, 4, videoCard({ profile: 'sm4' }));
    const view = new DataView(block.buffer, 4);
    // 7.15.11.65, the low half of the LARGE_INTEGER first.
    assert.deepEqual(Array.from({ length: 6 }, (_, k)=>view.getUint32(k * 4, true)),
        [0x000b0041, 0x0007000f, 0x10de, 0x0191, 0x039c10de, 0xa2]);
    assert.deepEqual(block.slice(28, 44), ADAPTER_GUID);
    assert.deepEqual([...block.slice(0, 4), ...block.slice(44)], Array(8).fill(0xee));
});
