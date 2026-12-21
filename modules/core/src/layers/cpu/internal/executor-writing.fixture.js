/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { getEnvironmentData } from 'node:worker_threads';
import { joined, openWords } from '@bottlify/cellar';
import { signalStopped } from './executor-channel.js';

// Reserve before reporting ready so the same write can be interrupted during boot or later.
const { parent, extra } = await joined();
const action = getEnvironmentData('executor-write');
for (const ask of ['keepRoom', 'room'])
{
    const at = parent.ask('store', ask, ['same', 4096]);
    assert.ok(at >= 0);
    new Uint8Array(extra.cache.shared.memory.buffer, at, 4096).fill(1);
}
if (action === 'boot')
{
    process.exit(7);
}
parent.tell('executor', 'built', []);
while (!parent.closed() && parent.takeWords() === null)
{
    parent.idle(100);
}
if (action === 'exit' || action === 'exit during dispose')
{
    process.exit(7);
}
if (parent.closed())
{
    signalStopped(openWords(extra.state));
}
else
{
    parent.tell('executor', 'failed', ['lost while writing']);
    parent.close();
}
// Stay until terminated, as a worker that failed with work still pending can.
setInterval(()=>{}, 1000);
