/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A child of wine-tests.mjs `--engine` taken for Safari's page: what the engine decides by the
 * browser's name - the bottle's size, what is made for JavaScriptCore - it decides as there.
 * Under node too, for the arm beside, or two machines would be compared and not two engines.
 */

import './jsc.preload.mjs';

// Bun's threads have a page's `self.postMessage` and hear nothing by `self.onmessage`: with it the
// translator listened there, never answered, and every test ran on the interpreter.
globalThis.postMessage = /** @type {any} */ (undefined);

const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'
    + ' (KHTML, like Gecko) Version/26.2 Safari/605.1.15';
Object.defineProperty(globalThis.navigator, 'userAgent', { get: ()=>SAFARI, configurable: true });
try
{
    // Bun has it for the sake of packages that ask.
    delete /** @type {any} */ (process.versions).v8;
}
catch {
    // Not to be taken away here: the run says which engine it is (`engineOf`).
}
