/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { joined, openWords } from '@bottlify/cellar';
import { signalStopped } from './executor-channel.js';
import { createCorkHost } from './cork-host.js';

const here = await joined();
const { config, engineUrl, memory } = here.extra;
const host = createCorkHost({ ...config, memory, engine: await import(engineUrl), run: here });
// Hold the lock across the start of disposal, however late the process runs.
host.frames().locked(()=>{
    here.parent.tell('executor', 'built', []);
    while (!here.parent.closed())
    {
        here.parent.idle(100);
    }
});
signalStopped(openWords(here.extra.state));
