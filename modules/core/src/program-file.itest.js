/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's file is not kept once its process is built (decision A13): its
 * image lies in the machine's memory, and what asks after it - its import
 * slots as the file left them, the engine's collector - is answered from
 * there, as it was when the file was held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createApp } from './app.js';
import { parsePe, readImports, rvaToFileOffset } from './layers/loader/internal/pe.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);

test('a built process holds no program file and shows its import slots as the file left them',
    { timeout: 60000 }, async t=>{
        /** @type {{ sleep: number, exit: number }} */
        let slots = { sleep: 0, exit: 0 };
        /** What the file has at each slot, read before the program starts. @type {number[][]} */
        const left = [];
        /** @type {WeakRef<ArrayBufferLike>[]} */
        const file = [];
        const start = async()=>{
            const built = buildExe({
                imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
                code: ({ iat })=>{
                    slots = { sleep: iat('Sleep'), exit: iat('ExitProcess') };
                    return [0x68, ...u32(4000), 0xff, 0x15, ...u32(slots.sleep),
                        0x6a, 9, 0xff, 0x15, ...u32(slots.exit)];
                },
            });
            const image = parsePe(built);
            for (const { entries } of readImports(built, image))
            {
                for (const { iatRva } of entries)
                {
                    const at = rvaToFileOffset(image, iatRva);
                    left.push([image.imageBase + iatRva, ...built.slice(at, at + 4)]);
                }
            }
            file.push(new WeakRef(built.buffer));
            return createApp(/** @type {any} */ ({ executable: built, imagePath: 'C:\\held.exe',
                suspended: true }));
        };
        const app = await start();
        t.after(()=>app.dispose());
        assert.equal(left.length, 2);
        assert.ok(left.every(([, ...value])=>value.some(byte=>byte !== 0)),
            'the file has each slot unbound, a name\'s address');
        for (const [address, ...value] of left)
        {
            assert.deepEqual([...app.debug.read(address, 4)], value,
                `the slot at ${address.toString(16)} as the file left it`);
        }
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc');
        for (let turn = 0; turn < 3; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
            gc();
        }
        assert.equal(file[0].deref(), undefined, 'the program\'s file is not held');
    });
