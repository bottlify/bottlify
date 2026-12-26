/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An engine that takes no shared memory to compile from, as the specification lets it: a file of
 * its own, as a thread asks its engine once (`batch-rooms.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, piece, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';

test('where the engine compiles nothing from shared memory a batch is made in an array, and runs',
    async()=>{
        const { Module, compile } = WebAssembly;
        /** @param {any} bytes */
        const own = bytes=>{
            if ((bytes.buffer ?? bytes) instanceof SharedArrayBuffer)
            {
                throw new TypeError('a shared buffer');
            }
        };
        let compiled = 0;
        WebAssembly.Module = /** @type {any} */ (new Proxy(Module, { construct(target, [bytes]){
            own(bytes);
            return new target(bytes);
        } }));
        WebAssembly.compile = /** @type {any} */ (async(/** @type {any} */ bytes)=>{
            own(bytes);
            compiled++;
            return compile(bytes);
        });
        const m = machine({ worker: true, translators: 1 });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            const starts = [0x2000, 0x3000, 0x4000];
            starts.forEach((at, i)=>m.write(at, piece(i, 50, 3).code));
            starts.forEach(at=>m.runtime.noteHot(at, 0, 2));
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
            m.setReg(4, 0x80000);
            starts.forEach(at=>assert.equal(m.runtime.run(m.runtime.entryOf(at), 1000).kind,
                'halt'));
            assert.ok(compiled > 0);
            assert.deepEqual(Object.keys(/** @type {any} */ (m.runtime.diagnostics()).refused),
                ['batch room: the engine does not compile from shared memory']);
        }
        finally
        {
            Object.assign(WebAssembly, { Module, compile });
            await m.runtime.flush();
        }
    });
