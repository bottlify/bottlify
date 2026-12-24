/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory goes once its app is disposed: nothing of the engine holds it
 * past the run. A registry a module kept (a thread's held registers, a texture's
 * held bytes) held every run's cache, and with it the memory, for the life of
 * the process - a launcher that started a second game kept the first's. A page that keeps
 * the app itself holds none of it either: what the package hands out lets go at dispose().
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createApp } from './app.js';
import { createApp as createPackaged } from './index.js';
import { GUEST_KEY } from './system/buffers.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

for (const [what, create, held] of /** @type {[string, (options: any) => Promise<any>, boolean][]} */ ([
    ['a disposed app\'s memory is collected', createApp, false],
    ['so is the package\'s, the app still held',
        options=>createPackaged({ ...options, host: 'thread' }), true]]))
{
    test(what, { timeout: 120_000 }, async()=>{
        setFlagsFromString('--expose-gc');
        const collect = /** @type {() => void} */ (runInNewContext('gc'));
        let made = 0;
        let gone = 0;
        /** @type {any} */
        let kept = null;
        const watched = new FinalizationRegistry(()=>{
            gone++;
        });
        const was = /** @type {any} */ (globalThis)[GUEST_KEY];
        /** @type {any} */ (globalThis)[GUEST_KEY] = { mark: (/** @type {object} */ memory)=>{
            made++;
            watched.register(memory, null);
        } };
        try
        {
            await (async()=>{
                const app = await create({
                    executable: buildExe({
                        imports: { 'KERNEL32.dll': ['ExitProcess'] },
                        code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
                    }),
                    imagePath: 'C:\\App\\quiet.exe',
                });
                await app.run({ timeoutMs: 30_000 });
                await app.dispose();
                kept = held ? app : null;
            })();
            const left = ()=>made - gone;
            for (let tries = 0; tries < 50 && left() > 0; tries++)
            {
                collect();
                await new Promise(resolve=>setTimeout(resolve, 20));
            }
            assert.ok(made > 0, 'the run\'s memory was seen made');
            assert.equal(gone, made, 'every memory of the run collected');
            assert.equal(kept !== null, held);
        }
        finally
        {
            /** @type {any} */ (globalThis)[GUEST_KEY] = was;
        }
    });
}
