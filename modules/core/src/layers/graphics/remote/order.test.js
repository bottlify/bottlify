/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Two roots of a process over two rings, read one apart from the other. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReceiver, createSender } from './channel.js';
import { createOrder, createPassed } from './order.js';
import { createRingMemory } from './ring.js';
import { WAIT } from './wire.js';

/** @param {number} count */
function rootsOf(count){
    const order = createOrder();
    const passed = createPassed();
    /** The batches played, by the root they were of. @type {number[]} */
    const played = [];
    const roots = Array.from({ length: count }, (_, index)=>{
        const rings = { calls: createRingMemory({ capacity: 64 << 10, align: 8 }),
            replies: createRingMemory({ capacity: 64 << 10, align: 8 }) };
        const sender = createSender({ rings, serve: false, later: ()=>{}, order });
        const receiver = createReceiver({ rings, serve: false, order: passed, played: {
            read: ()=>void played.push(index), play: ()=>undefined,
            spent: (/** @type {any} */ bytes, /** @type {() => void} */ give)=>give() } });
        return { sender, receiver, call(){
            sender.writing();
            sender.writer.u8(0x55);
            sender.called(WAIT.NONE, 'SetRenderState');
        } };
    });
    return { order, passed, played, roots };
}

test('a root\'s calls wait for those the program made on another before them', ()=>{
    const { order, played, roots: [a, b] } = rootsOf(2);
    a.call();
    order.keep();
    b.call();
    a.call();
    b.call();
    a.sender.flush();
    b.sender.flush();
    b.receiver.take();
    assert.deepEqual(played, [], 'read first, it plays nothing before the first root did');
    a.receiver.take();
    assert.deepEqual(played, [0, 1, 0, 1]);
});

test('roots that share nothing are played as they are read', ()=>{
    const { played, roots: [a, b] } = rootsOf(2);
    a.call();
    b.call();
    b.sender.flush();
    b.receiver.take();
    assert.deepEqual(played, [1]);
});

test('nobody waits for a root that ended, or for the marks of one that failed', ()=>{
    const { order, passed, played, roots: [a, b, c] } = rootsOf(3);
    order.keep();
    a.call();
    a.sender.close();
    b.call();
    b.sender.flush();
    b.receiver.take();
    assert.deepEqual(played, [1], 'the first ended before the second was told a thing');
    c.call();
    c.sender.flush();
    c.receiver.take();
    assert.deepEqual(played, [1], 'the third waits for the second\'s mark');
    passed.broke();
    c.receiver.take();
    assert.deepEqual(played, [1, 2]);
});
