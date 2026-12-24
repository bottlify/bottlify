/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { createPlayer } from './player.js';

const LENGTH = 16000;
/** Bytes a millisecond of the sound plays: 8 kHz, mono, 8 bits. */
const PER_MS = 8;

/** Two seconds of sound started on a device whose taking the test does. */
function playing(){
    let now = 5000;
    let taken = 0;
    let written = 0;
    /** @type {string[]} */
    const told = [];
    const track = { gain: 1, room: ()=>65536 - (written - taken),
        pending: ()=>written - taken,
        write: (/** @type {Uint8Array} */ bytes)=>void (written += bytes.length),
        reset: ()=>void told.push('reset'), close: ()=>void told.push('close') };
    const player = createPlayer({ guest: guestOver(new Uint8Array(0x10000)), now: ()=>now,
        gain: ()=>1, output: ()=>({ open: ()=>track }) });
    const clip = player.start({ at: 0x100,
        format: { sampleRate: 8000, channels: 1, bitsPerSample: 8 } }, 0, LENGTH,
    { over: completed=>void told.push(completed ? 'over' : 'stopped') });
    return { told, player, clip, at: ()=>player.position(clip) / PER_MS,
        /** So long passes, in which the device takes so much. @param {number} ms */
        pass(ms, takes = 0){
            for (let at = 0; at < ms; at += 10)
            {
                now += 10;
                taken = Math.min(written, taken + takes / (ms / 10) * PER_MS);
                player.tick();
            }
        } };
}

test('a sound no device takes lasts its own length, and is dropped with the track', ()=>{
    // A page's sound is suspended until a click: nothing is ever taken.
    const { told, pass } = playing();
    pass(1990);
    assert.deepEqual(told, []);
    pass(10);
    assert.deepEqual(told, ['reset', 'close', 'over'], 'not heard all at once on a later click');
});

test('a device that is late is waited for', ()=>{
    const { told, at, pass } = playing();
    pass(200);
    assert.equal(at(), 0, 'nothing taken yet');
    pass(2000, 1500);
    assert.equal(Math.round(at()), 1500);
    assert.deepEqual(told, [], 'past its length by the clock, and still heard');
    pass(490);
    assert.deepEqual(told, []);
    pass(10, 500);
    assert.deepEqual(told, ['close', 'over']);
});

test('one that stops in the middle and never goes on lasts the rest by the clock', ()=>{
    const { told, at, pass } = playing();
    pass(800, 800);
    pass(490);
    assert.equal(Math.round(at()), 800, 'late, as far as anyone knows');
    pass(110);
    assert.equal(Math.round(at()), 1400);
    pass(590);
    assert.deepEqual(told, []);
    pass(10);
    assert.deepEqual(told, ['reset', 'close', 'over']);
});

test('one that wakes in the middle is waited for again, and the position never goes back', ()=>{
    const { told, at, pass } = playing();
    pass(1000);
    assert.equal(Math.round(at()), 1000, 'by the clock');
    pass(600, 600);
    assert.equal(Math.round(at()), 1000, 'it stays until the device comes there');
    pass(700, 700);
    assert.equal(Math.round(at()), 1300);
    assert.deepEqual(told, []);
    pass(700, 700);
    assert.deepEqual(told, ['close', 'over']);
});

test('sound given as it is makes nothing for the expanding it does not need', async()=>{
    const player = createPlayer({ guest: guestOver(new Uint8Array(0x10000)), now: ()=>0,
        gain: ()=>1 });
    const track = { writeMade: ()=>{} };
    const piece = { at: 0x100, length: 64, fed: 0 };
    const made = await bytesMadeIn('winmm/player.js', ()=>{
        for (let i = 0; i < 10_000; i++)
        {
            piece.fed = 0;
            player.feed(track, piece, 4);
        }
    }, { windows: 4 }) / 10_000;
    assert.ok(made < 8, `${made} bytes a piece`);
});
