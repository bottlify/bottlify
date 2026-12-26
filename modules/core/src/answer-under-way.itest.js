/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A timed wait ends by what it waits for where that is on its way as the wait begins, though the
 * guest's clock is behind the host's by more than the wait: after a stall the clock catches up in
 * the program's waits, and none of them may end before the host has had a turn to answer in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [AF_INET, SOCK_STREAM, IPPROTO_TCP, FD_READ] = [2, 1, 6, 1];
const WAIT_OBJECT_0 = 0;
const WAIT_MS = 200;
/** Past what one credit of the clock holds and the wait together. */
const STALL_MS = 700;

/** How the bytes come back. @type {Record<string, (back: () => void) => void>} */
const WAYS = {
    'a settled promise': back=>void Promise.resolve().then(back),
    'a turn of the event loop': back=>void setImmediate(back),
};

/** A network of one server, which says back what it is sent; the way to it is found slowly.
 * @param {(back: () => void) => void} bring */
const echo = bring=>{
    /** @type {any} */
    let inbound = null;
    return {
        attach: (/** @type {any} */ one)=>void (inbound = one),
        connect: async()=>{
            // The host held up, as by a load: the guest's clock falls behind.
            const until = performance.now() + STALL_MS;
            while (performance.now() < until);
            return {};
        },
        send: (/** @type {number} */ stream, /** @type {Uint8Array} */ bytes)=>
            bring(()=>inbound.received(stream, bytes)),
    };
};

for (const [bits, cores] of /** @type {[32 | 64, number][]} */ ([[32, 1], [64, 1], [32, 2], [64, 2]]))
{
    for (const [way, bring] of Object.entries(WAYS))
    {
        test(`a reply that ${way} brings ends the wait for it: ${bits} bits, executors: ${cores}`,
            { timeout: 60_000 }, async t=>{
                const app = await createApp({ exitNotice: false, win32: { network: echo(bring) },
                    cpu: { cores, ...cores > 1 ? { eager: true, placement: 'beside' } : {} },
                    executable: widthProgram(bits, {
                        imports: { 'KERNEL32.dll': ['WaitForSingleObject', 'ExitProcess'],
                            'WS2_32.dll': ['WSAStartup', 'socket', 'connect', 'send',
                                'WSACreateEvent', 'WSAEventSelect'] },
                        data: { wsa: 512, socket: 8, event: 8,
                            address: [AF_INET, 0, 0, 80, 10, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0] },
                    }, w=>{
                        w.call('WSAStartup', [0x202, at('wsa')]);
                        w.call('socket', [AF_INET, SOCK_STREAM, IPPROTO_TCP]);
                        w.keep('socket');
                        w.call('connect', [held('socket'), at('address'), 16]);
                        w.fold();
                        w.call('WSACreateEvent');
                        w.keep('event');
                        w.call('WSAEventSelect', [held('socket'), held('event'), FD_READ]);
                        w.call('send', [held('socket'), at('address'), 4, 0]);
                        w.call('WaitForSingleObject', [held('event'), WAIT_MS]);
                        w.fold();
                        w.exit();
                    }) });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 30_000 }), WAIT_OBJECT_0);
            });
    }
}
