/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A record of a ring's run refused its room: it alone is not made, those after it find the
 * objects they name, and the loss is told once, by the call that carried the run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoRoom } from '../../cache/scratch.js';
import { commandSlot, runCommands } from '../d3d9/commands.js';
import { Astray, CallRefused, answerTo, lostCalls, playedCall } from './lost-rooms.js';

/** @param {[string, ...number[]][]} calls */
const recordsOf = calls=>new Uint8Array(Uint32Array.from(calls.flatMap(([name, ...args])=>
    [commandSlot(name), (2 + args.length) * 4, ...args])).buffer);
const RECORDS = recordsOf([['SetTexture', 0, 1], ['SetStreamSource', 0, 2, 0, 16],
    ['StretchRect', 3, 0, 4, 0, 0], ['SetIndices', 5], ['DrawPrimitive', 4, 0, 1]]);
const OBJECTS = ['texture', 'buffer', 'from', 'to', 'indices'];

/** A device that throws at the calls named. @param {string[]} refused @param {() => Error} error */
const device = (refused, error)=>{
    /** @type {string[]} */
    const made = [];
    return { made, target: new Proxy({}, { get: (_, name)=>(/** @type {any[]} */ ...args)=>{
        if (refused.includes(String(name)))
        {
            throw error();
        }
        made.push(`${String(name)} ${args.join()}`);
        return 0;
    } }) };
};
const never = ()=>assert.fail('no record is refused by the device');
const noRoom = ()=>new NoRoom('rows', 4096);

test('a record with no room is not made, and those after it are, with their own objects', ()=>{
    const { made, target } = device(['StretchRect', 'SetStreamSource'], noRoom);
    playedCall();
    assert.equal(runCommands(target, RECORDS, OBJECTS, never), 5, 'the run holds as many');
    // A call made within another one's play is told with it.
    playedCall();
    assert.equal(lostCalls(), null);
    assert.match(String(lostCalls()), /^2 calls not made: no room .* 4096 bytes of rows/);
    assert.deepEqual(made, ['SetTexture 0,texture', 'SetIndices indices', 'DrawPrimitive 4,0,1']);
    playedCall();
    assert.equal(lostCalls(), null, 'told once');
});

test('a record its renderer refuses is lost alone too, and answered as Windows answers it', ()=>{
    const refusal = new CallRefused('no such indices', -1);
    const { made, target } = device(['SetIndices'], ()=>refusal);
    playedCall();
    assert.equal(runCommands(target, RECORDS, OBJECTS, never), 5);
    assert.equal(lostCalls(), 'a call not made: no such indices');
    assert.equal(made.length, 4);
    assert.deepEqual([answerTo(refusal, 7), answerTo(noRoom(), 7)], [-1, 7]);
});

test('one the device failed in is lost alone too, and told with where it failed', ()=>{
    const { made, target } = device(['SetIndices'], ()=>new TypeError('ours'));
    playedCall();
    assert.equal(runCommands(target, RECORDS, OBJECTS, never), 5);
    assert.match(String(lostCalls()), /^a call not made: TypeError: ours\n\s+at /);
    assert.equal(made.length, 4);
});

test('a failure ends the run where nobody plays what was recorded, or none after it is to be'
    + ' trusted', ()=>{
    for (const error of [noRoom, ()=>new TypeError('ours')])
    {
        assert.throws(()=>runCommands(device(['SetIndices'], error).target, RECORDS, OBJECTS,
            never), { name: error().name });
    }
    playedCall();
    assert.throws(()=>runCommands(device(['SetIndices'], ()=>new Astray('apart')).target,
        RECORDS, OBJECTS, never), Astray);
    assert.equal(lostCalls(), null);
});
