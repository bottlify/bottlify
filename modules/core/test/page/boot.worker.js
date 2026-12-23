/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The engine's modules put together, none of it started. */
const assembled = (async()=>{
    const [{ assembleModules }, { runConfig }] = await Promise.all([
        import('../../src/core.js'), import('../../src/layers/testing.fixture.js')]);
    return assembleModules(await runConfig());
})();

// Set before anything is waited for, the imports too: a message that comes earlier is lost.
self.onmessage = async event=>{
    const message = event.data;
    if (message && message.peer === 'bottlify-probe' && message.verb === 'ping')
    {
        const modules = (await assembled).diagnostics()
            .map(entry=>`${entry.name}[${entry.status}]`);
        self.postMessage({
            peer: 'bottlify-probe',
            verb: 'pong',
            modules,
            coreVersion: '0.0.0',
        });
    }
};

// A build that fails is the worker's error, which the page reports.
await assembled;
