/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * For a test of the win32 layer with no process over it: the layer made with
 * every library's code brought, as a process brings what it loads.
 */

import { win32Module } from './module.js';
import { testRun } from '../log/testing.fixture.js';

/**
 * @param {Parameters<typeof win32Module.create>[0]} config
 * @param {Parameters<typeof win32Module.create>[1]} host
 */
export async function createBrought(config, host){
    const api = await win32Module.create({ run: testRun, ...config }, host);
    await Promise.all(Object.keys(api.libraries()).map(name=>api.bring(name)));
    return api;
}
