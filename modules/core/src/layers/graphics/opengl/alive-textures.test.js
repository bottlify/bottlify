/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AliveTextures } from './alive-textures.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

/** @param {number[]} names */
const groupOf = names=>({ textures: { objects: new Map(names.map(name=>[name, { name }])) } });

test('the textures alive in the share groups are walked and asked for with nothing made', async()=>{
    const groups = new Set([groupOf([1, 2, 5]), groupOf([2, 3]), groupOf([])]);
    const [first, second] = groups;
    const alive = new AliveTextures(groups);
    const walked = ()=>{
        /** @type {any[]} */
        const textures = [];
        alive.forEach(texture=>textures.push(texture));
        return textures;
    };
    const all = ()=>[first, second].flatMap(group=>[...group.textures.objects.values()]);
    assert.deepEqual(walked(), all());
    const gone = first.textures.objects.get(5);
    assert.ok(all().every(texture=>alive.has(texture)));
    assert.equal(alive.has({ name: 1 }), false, 'another texture of a name in use');
    first.textures.objects.delete(5);
    first.textures.objects.set(7, { name: 7 });
    assert.deepEqual(walked(), all(), 'as they are at the look');
    assert.equal(alive.has(gone), false, 'one deleted is not alive');
    groups.clear();
    assert.deepEqual(walked(), [], 'and none is held after');

    const many = new Set([groupOf(Array.from({ length: 3000 }, (_, k)=>k + 1))]);
    let seen = 0;
    const live = new AliveTextures(many);
    const visit = (/** @type {any} */ texture)=>{
        seen += live.has(texture) ? 1 : 0;
    };
    const look = ()=>live.forEach(visit);
    look();
    seen = 0;
    look();
    assert.equal(seen, 3000);
    // A set of three thousand: 160 KB a look.
    const made = await bytesPerCall(look);
    assert.ok(made < 64, `${made} bytes a look`);
});
