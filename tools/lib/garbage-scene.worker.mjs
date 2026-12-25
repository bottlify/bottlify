/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The engine's thread of a garbage run in a page (`checks/garbage-page.mjs`), its sound left to
 * the page: a mark of how far the scene is answers to `__mark()`, and `__known(n)` makes garbage
 * on purpose, both asked by the protocol. */

import { requireGraphicsWorker } from '../../modules/core/src/host/graphics-worker.js';
import { makeKnown, startScene } from './garbage-scene.mjs';

const port = /** @type {any} */ (globalThis);
port.onmessage = async(/** @type {MessageEvent} */ { data })=>{
    const { program, graphics, heard, ...scene } = data;
    try
    {
        const executable = new Uint8Array(await (await fetch(program)).arrayBuffer());
        port.__mark = await startScene({ ...scene, executable,
            openWorker: graphics ? requireGraphicsWorker({ frames: 'none', url: new URL(
                '../../modules/core/test/page/game/fake-graphics.worker.js', import.meta.url) })
                : undefined,
            listen: heard ? async output=>port.postMessage({ output }) : undefined });
        port.__known = makeKnown;
        port.postMessage({ started: true });
    }
    catch (e){
        port.postMessage({ failed: e instanceof Error ? e.stack ?? e.message : String(e) });
    }
};
