/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { filesystemModule } from '../../filesystem/module.js';
import { logHost } from '../../log/testing.fixture.js';
import { createVolume } from '../kernel32/vfs.js';
import { saveFile } from './save-file.js';

test('a save replaces a longer file, makes a new one, and says which name would not open',
    async t=>{
        const files = /** @type {any} */ (createVolume(await filesystemModule.create(
            { pageFile: await testPageFile() }, await logHost()), null));
        t.after(()=>filesystemModule.dispose());
        for (const bytes of [Uint8Array.of(1, 2, 3, 4), Uint8Array.of(9), new Uint8Array(0)])
        {
            assert.equal(saveFile(files, 'C:\\a.ini', bytes), true);
            const node = files.open('C:\\a.ini', { read: true });
            assert.deepEqual(files.read(node, 0, 16), bytes);
            files.close(node);
        }
        assert.equal(saveFile(files, 'C:\\none\\a.ini', new Uint8Array(1)), null);
    });

test('a save over a file not fetched yet waits for none of its old bytes', ()=>{
    /** @type {{ held: Uint8Array | null }} */
    const file = { held: null };
    const files = {
        stat: ()=>({ size: file.held?.length ?? 100 }), open: ()=>file, close: ()=>{},
        remove: ()=>assert.fail('the file is there'),
        /** @param {any} node @param {number} size */
        truncate: (node, size)=>{
            assert.equal(size, 0);
            node.held = new Uint8Array(0);
        },
        /** @param {any} node @param {number} _at @param {Uint8Array} bytes */
        write: (node, _at, bytes)=>{
            if (!node.held)
            {
                throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks: [] });
            }
            node.held = bytes.slice();
            return bytes.length;
        },
    };
    assert.equal(saveFile(files, 'C:\\a.lnk', Uint8Array.of(5, 6)), true);
    assert.deepEqual(file.held, Uint8Array.of(5, 6));
});
