/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';

/**
 * Lets `app` go as the test ends, and fails the test for anything lost till then: a loss is
 * said and the program goes on, so a test that does not ask passes over it.
 *
 * @param {{ after: (run: () => any) => void }} t
 * @param {{ on: (name: any, handler: (event: any) => void) => any, dispose: () => any }} app
 */
export function endsWithoutLoss(t, app){
    /** @type {string[]} */
    const losses = [];
    app.on('loss', ({ api, detail })=>losses.push(`${api}: ${detail}`));
    t.after(async()=>{
        await app.dispose();
        // Last of all: what is thrown here leaves out what the test let go of after it.
        t.after(()=>assert.deepEqual(losses, [], 'nothing was lost'));
    });
}
