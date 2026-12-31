/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { checkMessage, sharedIn } from './shared-messages.mjs';
import './test-preload.mjs';

const MEMORY = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });

test('shared memory is found wherever a message has it, and only that', ()=>{
    const page = new Uint8Array(MEMORY.buffer, 0, 64);
    assert.equal(sharedIn({ id: 1, room: [new Uint8Array(4), page] }), 'message.room.1');
    assert.equal(sharedIn(new Map([['a', { of: MEMORY.buffer }]])), 'message.a.of');
    assert.equal(sharedIn({ deep: { memory: MEMORY } }), 'message.deep.memory');
    assert.equal(sharedIn({ id: 1, bytes: new Uint8Array(8), text: 'x', none: null }), null);
    assert.equal(sharedIn(7), null);
});

test('a message past a thread\'s set-up throws where it is sent; a set-up goes', ()=>{
    const { port1, port2 } = new MessageChannel();
    const view = new Uint8Array(MEMORY.buffer, 0, 64);
    try
    {
        assert.throws(()=>port1.postMessage({ id: 1, room: [view] }), /message\.room\.0 is shared/);
        assert.doesNotThrow(()=>port1.postMessage({ ready: true, workspace: { memory: MEMORY } }));
        assert.doesNotThrow(()=>port1.postMessage({ id: 1, room: [64, 64] }));
        assert.doesNotThrow(()=>port1.postMessage({ type: 'page-link', end: { of: view } }));
        assert.doesNotThrow(()=>port1.postMessage({ type: 'join', link: { of: view } }));
        assert.throws(()=>port1.postMessage({ type: 'log-memory', end: view }), /message\.end/);
        assert.throws(()=>checkMessage({ record: { module: view } }), /message\.record\.module/);
    }
    finally
    {
        port1.close();
        port2.close();
    }
});

test('what sets up a page that holds no run goes once to a port, and only as it is', ()=>{
    const { port1, port2 } = new MessageChannel();
    const other = new MessageChannel();
    const clock = new Uint8Array(MEMORY.buffer, 0, 64);
    const run = { type: 'run', ram: MEMORY, controls: MEMORY.buffer, keeperAt: 0, leaving: 0,
        leavingAt: 0, sleepsAt: 0 };
    try
    {
        for (const message of [run, { type: 'clock', clock }, { type: 'meter', clock },
            { type: 'sound', output: { ram: MEMORY } }, { memory: { ram: MEMORY }, session: 1 }])
        {
            assert.doesNotThrow(()=>port1.postMessage(message));
            assert.throws(()=>port1.postMessage(message), /sets no thread up/, 'a second time');
            assert.doesNotThrow(()=>other.port1.postMessage(message), 'another thread');
        }
        assert.throws(()=>port2.postMessage({ ...run, frame: 1 }), /sets no thread up/);
        assert.throws(()=>port2.postMessage({ type: 'run', ram: MEMORY }), /sets no thread up/);
        assert.throws(()=>port2.postMessage({ type: 'clock', clock, at: 5 }), /sets no thread up/);
        assert.throws(()=>port2.postMessage({ memory: { ram: MEMORY } }), /sets no thread up/);
    }
    finally
    {
        for (const port of [port1, port2, other.port1, other.port2])
        {
            port.close();
        }
    }
});
