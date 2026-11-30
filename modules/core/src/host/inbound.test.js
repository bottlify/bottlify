/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the engine reads the page\'s messages out of their shared ring as a browser reads one,'
    + ' which decodes no shared view', async()=>{
    // A browser's TextDecoder refuses a view of a SharedArrayBuffer and
    // Node's does not, so the browser's rule is put in its place.
    const Original = globalThis.TextDecoder;
    class BrowserDecoder extends Original {
        /** @param {any} [input] @param {any} [options] */
        decode(input, options){
            if (input?.buffer instanceof SharedArrayBuffer)
            {
                throw new TypeError('The provided ArrayBufferView value must not be shared.');
            }
            return super.decode(input, options);
        }
    }
    globalThis.TextDecoder = BrowserDecoder;
    try
    {
        const stamp = Date.now();
        // Cellar loaded first here, its decoder the browser's.
        const { createRingMemory } = await import('@bottlify/cellar');
        const { createInboundReader, createInboundWriter } =
            await import(`./inbound.js?browser=${stamp}`);
        const memory = createRingMemory(4096);
        /** @type {any[]} */
        const received = [];
        const reader = createInboundReader(memory, (/** @type {any} */ message)=>
            received.push(message));
        createInboundWriter(memory).send({ type: 'input', event: { kind: 'key', code: 'KeyA' } },
            ()=>{});
        assert.equal(reader.drain(), 1);
        assert.deepEqual(received, [{ type: 'input', event: { kind: 'key', code: 'KeyA' } }]);
    }
    finally
    {
        globalThis.TextDecoder = Original;
    }
});

test('an input event crosses the ring as bytes, every field it can carry as it was sent',
    async()=>{
        const { createRingMemory } = await import('@bottlify/cellar');
        const { createInboundReader, createInboundWriter, decodeInbound, encodeInbound } =
            await import('./inbound.js');
        /** @type {any[]} */
        const events = [
            { kind: 'key', code: 'KeyA', down: true },
            { kind: 'key', vk: 0x41, scan: 0x1e, extended: false, scanGiven: 0, injected: true,
                down: false },
            { kind: 'text', text: 'é漢😀' },
            { kind: 'pointerMove', x: 10.5, y: -3, dx: 1, dy: -1 },
            { kind: 'pointerButton', button: 'left', down: true },
            { kind: 'wheel', delta: -120 },
            { kind: 'focus', gained: false },
            { kind: 'padAxis', axis: 1, value: -0.25 },
            { kind: 'padButton', index: 3, down: true, value: 1 },
            { kind: 'type', text: '' },
        ];
        for (const event of events)
        {
            assert.deepEqual(decodeInbound(encodeInbound({ type: 'input', event })),
                { type: 'input', event }, JSON.stringify(event));
        }
        assert.deepEqual(decodeInbound(encodeInbound({ type: 'visibility', hidden: true })),
            { type: 'visibility', hidden: true });
        assert.throws(()=>encodeInbound({ type: 'input',
            event: /** @type {any} */ ({ kind: 'key', code: 'KeyA', pressure: 1 }) }), /pressure/);
        assert.throws(()=>encodeInbound({ type: 'input',
            event: /** @type {any} */ ({ kind: 'key', down: 'yes' }) }), /down/);
        assert.throws(()=>encodeInbound({ type: 'input',
            event: /** @type {any} */ ({ kind: 'tilt' }) }),
        /tilt/);

        // In order through the ring, one too long for a record posted between them.
        const memory = createRingMemory(4096);
        /** @type {any[]} */
        const received = [];
        const reader = createInboundReader(memory, message=>received.push(message));
        const writer = createInboundWriter(memory);
        writer.send({ type: 'input', event: events[0] }, ()=>assert.fail('not posted'));
        const paste = { type: 'input', event: { kind: 'paste', text: 'x'.repeat(4096) } };
        writer.send(/** @type {any} */ (paste), ()=>{
            reader.drain();
            received.push('posted');
        });
        writer.send({ type: 'input', event: events[3] }, ()=>assert.fail('not posted'));
        reader.drain();
        assert.deepEqual(received, [{ type: 'input', event: events[0] }, 'posted',
            { type: 'input', event: events[3] }]);
    });
