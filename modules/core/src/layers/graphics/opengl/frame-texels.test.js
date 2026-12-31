/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameTexels, ROOM_BYTES, SMALL_TEXELS } from './frame-texels.js';

/** Rooms handed out, `most` of them at the most. @param {number} [most] */
function rooms(most = Infinity){
    const figures = { made: 0, out: 0 };
    /** @type {(name: string, length: number) => any} */
    const hold = (_name, length)=>{
        if (figures.out === most)
        {
            throw Object.assign(new RangeError('none'), { name: 'NoRoom' });
        }
        figures.made++;
        figures.out++;
        return { bytes: new Uint8Array(length), until: ()=>{}, release: ()=>void figures.out-- };
    };
    return { hold, figures };
}

test('a frame\'s texels lie apart until it is replayed, and the next frame has its rooms', ()=>{
    const { hold, figures } = rooms();
    const texels = new FrameTexels(hold);
    for (let frame = 0; frame < 20; frame++)
    {
        /** @type {{ room: any, at: number, length: number, byte: number }[]} */
        const put = [];
        for (let k = 0; k < 60; k++)
        {
            const length = 1 + (k * 997 + frame * 13) % SMALL_TEXELS;
            assert.ok(texels.take(length));
            const { room, at } = texels;
            assert.equal(at % 16, 0);
            assert.ok(at + length <= ROOM_BYTES);
            room?.bytes.fill(k + 1, at, at + length);
            put.push({ room, at, length, byte: k + 1 });
        }
        for (const { room, at, length, byte } of put)
        {
            assert.ok(room.bytes.subarray(at, at + length).every((/** @type {number} */ one)=>
                one === byte), `frame ${frame}, ${byte}`);
        }
        texels.replayed();
    }
    assert.ok(figures.made < 10, `${figures.made} rooms for twenty frames alike`);
    texels.take(1);
    texels.replayed();
    assert.equal(figures.out, 1, 'those a smaller frame left empty go back');
    texels.replayed();
    assert.equal(figures.out, 0, 'and all of them after one that took none');
});

test('with no room to be had nothing is taken, and what was taken stands', ()=>{
    const { hold, figures } = rooms(1);
    const texels = new FrameTexels(hold);
    let taken = 0;
    while (texels.take(SMALL_TEXELS))
    {
        taken++;
    }
    assert.equal(taken, ROOM_BYTES / SMALL_TEXELS);
    assert.equal(texels.take(SMALL_TEXELS), false);
    texels.release();
    assert.equal(figures.out, 0);
    assert.equal(new FrameTexels(undefined).take(1), false);
});
