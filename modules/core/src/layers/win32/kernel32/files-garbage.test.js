/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a file call makes for the collector: a game that loads asks after thousands of files, and
 * each open left some 20 KB of names read and paths parsed anew. A bound a call, for a file there
 * and one not there, by both widths; and a name looked for costs the same in a folder of
 * hundreds.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { filesystemModule } from '../../filesystem/module.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { NO_HEAP, guestOver } from '../common/guest.fixture.js';
import { createFileFunctions } from './files.js';
import { createVolume } from './vfs.js';

const [NAME, DATA] = [0x100, 0x1000];
const [GENERIC_READ, OPEN_EXISTING] = [0x80000000, 3];
const FOLDER = 'C:\\base\\maps\\game';

test('a file opened, asked after or looked for makes a few KB, in however large a folder',
    { timeout: 120_000 }, async()=>{
        const pageFile = await testPageFile({ budget: 8 << 20, segmentBytes: 1 << 20,
            disk: false });
        const fs = await filesystemModule.create({ pageFile }, await logHost());
        for (const folder of ['C:\\base', 'C:\\base\\maps', FOLDER])
        {
            fs.createDirectory(folder);
        }
        for (let n = 0; n < 400; n++)
        {
            fs.close(fs.open(`${FOLDER}\\mars_city_${n}.map`, { write: true,
                disposition: 'open-always' }));
        }
        const bytes = new Uint8Array(0x2000);
        const calls = /** @type {any} */ (createFileFunctions(/** @type {any} */ ({
            guest: guestOver(bytes), heap: NO_HEAP, files: createVolume(fs, /** @type {any} */ (null)),
            setLastError(){}, handles: createHandleTable() })));
        /** @param {string} text @param {boolean} wide */
        const name = (text, wide)=>{
            bytes.fill(0, NAME, NAME + 0x200);
            for (let i = 0; i < text.length; i++)
            {
                bytes[NAME + i * (wide ? 2 : 1)] = text.charCodeAt(i);
            }
        };
        /** @param {number} handle */
        const isOpen = handle=>handle >>> 0 !== 0xffffffff;
        /** @type {Record<string, { bound: number, call: (width: string) => boolean }>} */
        const asked = {
            CreateFile: { bound: 9000, call: width=>{
                const handle = calls[`CreateFile${width}`].handler([NAME, GENERIC_READ, 3, 0,
                    OPEN_EXISTING, 0, 0]);
                isOpen(handle) && calls.CloseHandle.handler([handle]);
                return isOpen(handle);
            } },
            GetFileAttributes: { bound: 4000, call: width=>
                isOpen(calls[`GetFileAttributes${width}`].handler([NAME])) },
            FindFirstFile: { bound: 9000, call: width=>{
                const handle = calls[`FindFirstFile${width}`].handler([NAME, DATA]);
                isOpen(handle) && calls.FindClose.handler([handle]);
                return isOpen(handle);
            } },
        };
        const over = [];
        for (const [path, there] of /** @type {[string, boolean][]} */ ([
            ['C:\\base/maps/game/mars_city_77.map', true],
            ['base\\maps\\game\\mars_city.override.map', false]]))
        {
            for (const width of ['A', 'W'])
            {
                name(path, width === 'W');
                for (const [what, { bound, call }] of Object.entries(asked))
                {
                    assert.equal(call(width), there, `${what}${width} ${path}`);
                    const { heap, buffers } = await allocationPerCall(
                        ()=>void call(width), { calls: 300 });
                    const made = Math.round(heap + buffers);
                    made > bound && over.push(`${what}${width} ${path}: ${made}, not ${bound}`);
                }
            }
        }
        assert.deepEqual(over, []);
    });
