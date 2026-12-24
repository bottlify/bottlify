/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { createMixer } from '../../audio/output/mixer.js';
import { DEVICE_LEAD_MS, mixBlock, playedTable } from '../../audio/output/mix.js';
import { soundMemory } from '../../audio/output/sound.fixture.js';
import { createPlayer } from './player.js';

const LENGTH = 16000;
/** Bytes a millisecond of the sound plays: 8 kHz, mono, 8 bits. */
const PER_MS = 8;
/** How long a device takes nothing before the clock plays in its place (`mixer.js`). */
const STANDS_MS = 500;

/** Two seconds of sound on the mixer's own track, whose device the test runs or lets stand. */
function playing(){
    let now = 5000;
    /** @type {string[]} */
    const told = [];
    const mixer = createMixer({ made: soundMemory(), now: ()=>now });
    const played = playedTable(mixer.table);
    const block = new Float32Array(480 * 2);
    const player = createPlayer({ guest: guestOver(new Uint8Array(0x10000)), now: ()=>now,
        gain: ()=>1, output: ()=>mixer });
    const clip = player.start({ at: 0x100,
        format: { sampleRate: 8000, channels: 1, bitsPerSample: 8 } }, 0, LENGTH,
    { over: completed=>void told.push(completed ? 'over' : 'stopped') });
    let last = 0;
    return { told, tracks: mixer.tracks, at: ()=>player.position(clip) / PER_MS,
        /** So long passes, the device taking blocks or not. @param {number} ms */
        pass(ms, runs = false){
            for (let at = 0; at < ms; at += 10)
            {
                now += 10;
                runs && mixBlock(played, block, 480);
                mixer.pump();
                player.tick();
                const reached = player.position(clip);
                assert.ok(told.length > 0 || reached >= last, `back from ${last} to ${reached}`);
                last = reached;
            }
        } };
}
/** Within a turn and the mixer's own lead. @param {number} got @param {number} wanted */
const near = (got, wanted)=>assert.ok(Math.abs(got - wanted) <= 100, `${got} for ${wanted}`);

test('a sound no device takes lasts its own length once the device is found standing', ()=>{
    // A page's sound is suspended until a click: nothing is ever taken.
    const { told, pass, tracks } = playing();
    // The device's lead is counted taken, as with one that plays.
    pass(STANDS_MS + 1980 - DEVICE_LEAD_MS);
    assert.deepEqual(told, []);
    pass(DEVICE_LEAD_MS + 40);
    assert.deepEqual(told, ['over']);
    assert.equal(tracks(), 0, 'not heard all at once on a later click');
});

test('a device that is late is waited for', ()=>{
    const { told, at, pass } = playing();
    pass(400);
    assert.equal(at(), 0, 'nothing taken yet');
    pass(1500, true);
    near(at(), 1500);
    pass(400);
    assert.deepEqual(told, [], 'past its length by the clock, and still heard');
    pass(700, true);
    assert.deepEqual(told, ['over']);
});

test('one that stops in the middle and never goes on lasts the rest by the clock', ()=>{
    const { told, at, pass } = playing();
    pass(800, true);
    const reached = at();
    near(reached, 800);
    pass(STANDS_MS - 20);
    near(at(), reached);
    pass(620);
    near(at(), reached + 600);
    assert.deepEqual(told, []);
    pass(700);
    assert.deepEqual(told, ['over']);
});

test('one that wakes in the middle goes on from there, and the position never goes back', ()=>{
    const { told, at, pass } = playing();
    pass(STANDS_MS + 500);
    near(at(), 500);
    pass(700, true);
    near(at(), 1200);
    assert.deepEqual(told, []);
    pass(900, true);
    assert.deepEqual(told, ['over']);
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
