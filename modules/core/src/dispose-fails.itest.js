/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's end where one part of it fails to: every step after it is done all the same - the
 * run's cache saved with what the next run starts from - and the first failure is the answer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** A program that ends with a port of the network its own. */
const listens = widthProgram(32, { imports: { 'KERNEL32.dll': ['ExitProcess'],
    'WS2_32.dll': ['WSAStartup', 'socket', 'bind', 'listen'] },
data: { started: 512, socket: 8, address: [2, 0, 0x1f, 0x90, ...new Array(12).fill(0)] } }, w=>{
    w.call('WSAStartup', [0x202, at('started')]);
    w.call('socket', [2, 1, 6]);
    w.keep('socket');
    w.call('bind', [held('socket'), at('address'), 16]);
    w.fold();
    w.call('listen', [held('socket'), 1]);
    w.fold();
    w.exit();
});

/** The run's cache in the origin's store, whose files are locked until it is closed. */
const CACHE = 'bottlify-cache.v1';

/** How a run's end went, and the files it still holds. @param {boolean} fails */
async function ended(fails){
    const opfs = fakeOpfs();
    /** @type {any[]} */
    const said = [];
    const app = await createApp({ executable: listens, pageFile: { root: opfs.root },
        win32: { network: { release(){
            if (fails)
            {
                throw new Error('the relay is gone');
            }
        } } } });
    app.on('error', (/** @type {any} */ event)=>said.push(event.reason));
    assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
    /** @type {any} */
    let failure = null;
    await app.dispose().catch((/** @type {any} */ e)=>{
        failure = e;
    });
    return { failure, said, held: opfs.names(CACHE).filter(name=>
        /** @type {any} */ (opfs.node(`${CACHE}/${name}`))?.locked) };
}

test('one part that fails to end keeps none of the rest from ending', { timeout: 60_000 },
    async()=>{
        assert.deepEqual(await ended(false), { failure: null, said: [], held: [] });
        const { failure, said, held: kept } = await ended(true);
        assert.match(failure.errors.join(), /the relay is gone/);
        assert.deepEqual(said, ['teardown']);
        assert.deepEqual(kept, [], 'the run\'s cache is closed, its files free for the next');
    });
