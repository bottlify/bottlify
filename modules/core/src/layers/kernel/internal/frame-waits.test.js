/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFrameWaits } from './frame-waits.js';

/** @param {ReturnType<typeof createFrameWaits>} waits @param {any} thread @param {number} now */
const told = (waits, thread, now)=>{
    /** @type {[string, number][]} */
    const said = [];
    waits.shows(thread);
    waits.closes(now, (name, ms)=>said.push([name, ms]));
    return said;
};

test('a long frame is told what the thread that showed it waited for, by name', ()=>{
    const waits = createFrameWaits();
    /** @type {any[]} */
    const [main, sound] = [{ name: 'main' }, { name: 'sound' }];
    told(waits, main, 1000);
    waits.ended(main, 'event', 'loader', 1010, 1050);
    waits.ended(sound, 'its buffer', 'mixer', 1000, 1100);
    waits.ended(main, '5 ms', 'its time', 1050, 1055);
    waits.ended(main, '7 ms', 'its time', 1060, 1067);
    waits.ended(main, 'event', 'sound', 1070, 1080);
    assert.deepEqual(told(waits, main, 1100), [['main waited: event x2 ended by sound', 50],
        ['main waited: Sleep x2 ended by its time', 12]]);
    assert.deepEqual(told(waits, main, 1200), [], 'each once');
});

test('a wait is counted to the frame it lay in, and not at all where that was short', ()=>{
    const waits = createFrameWaits();
    /** @type {any} */
    const main = { name: 'main' };
    told(waits, main, 1000);
    waits.ended(main, 'event', 'loader', 1001, 1020);
    assert.deepEqual(told(waits, main, 1030), [], 'a frame of 30 ms');
    waits.ended(main, 'event', 'loader', 900, 1090);
    waits.ended(main, 'a lock', 'loader', 1090, 1090.5);
    assert.deepEqual(told(waits, main, 1100), [['main waited: event x1 ended by loader', 60]]);
    assert.deepEqual(told(waits, null, 1300), [], 'shown by nobody');
});

test('more names than there is room for are told as one', ()=>{
    const waits = createFrameWaits();
    /** @type {any} */
    const main = { name: 'main' };
    told(waits, main, 0);
    for (let at = 0; at < 12; at++)
    {
        waits.ended(main, `event ${at}`, 'x', at * 10, at * 10 + 10);
    }
    const said = told(waits, main, 200);
    assert.equal(said.length, 8);
    assert.deepEqual(said[7], ['main waited: other waits x5 ended by x', 50]);
    assert.equal(said.reduce((sum, [, ms])=>sum + ms, 0), 120);
});
