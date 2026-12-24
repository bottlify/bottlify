/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CdpEndpoint } from './cdp.mjs';

/** An endpoint whose connection keeps what is sent. */
const endpoint = ()=>{
    const cdp = new CdpEndpoint('ws://none');
    cdp.ws = /** @type {any} */ ({ send(){} });
    return cdp;
};
const timers = ()=>process.getActiveResourcesInfo().filter(one=>one === 'Timeout').length;

test('a command answered or refused leaves no timer to keep the process up', async()=>{
    const cdp = endpoint();
    const before = timers();
    const answered = cdp.send('A', {}, null, 60_000);
    const refused = cdp.send('B', {}, null, 60_000);
    assert.equal(timers(), before + 2);
    cdp.dispatch({ id: 1, result: 7 });
    cdp.dispatch({ id: 2, error: { message: 'no' } });
    assert.equal(await answered, 7);
    await assert.rejects(refused, /^Error: no$/);
    assert.equal(timers(), before);
});

test('a command nothing answers is refused at its time, and a late answer is nobody\'s', async()=>{
    const cdp = endpoint();
    await assert.rejects(cdp.send('Page.slow', {}, null, 10), /timed out: Page\.slow/);
    cdp.dispatch({ id: 1, result: 7 });
    assert.equal(cdp.pending.size, 0);
});
