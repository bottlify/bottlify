/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { logHost } from '../../log/testing.fixture.js';
import { createFilesystemModule } from '../module.js';
import { watchReads } from './read-watch.js';

/** A volume with one file on it. @param {Record<string, any>} [config] */
async function volume(config = {}){
    const module = createFilesystemModule();
    const fs = await module.create({ pageFile: await testPageFile(), ...config },
        await logHost());
    const file = fs.open('C:\\a.bin', { read: true, write: true,
        disposition: fs.Disposition.CREATE_ALWAYS });
    fs.write(file, new Uint8Array(1000));
    return { module, fs, file };
}

const readArrays = (/** @type {any} */ module)=>module.diagnostics().metrics.readArrays;

test('a watched volume counts the arrays it answers by who asked, the most bytes first',
    async t=>{
        const { module, fs, file } = await volume({ watchReads: true });
        t.after(()=>module.dispose());
        /** @param {number} at @param {number} length */
        const small = (at, length)=>{
            fs.seek(file, at);
            return fs.read(file, length);
        };
        const whole = ()=>{
            fs.seek(file, 0);
            return fs.read(file, 5000);
        };
        assert.deepEqual(readArrays(module), { reads: 0, bytes: 0, callers: [] });
        small(0, 10);
        assert.equal(small(0, 20).length, 20);
        assert.equal(whole().length, 1000, 'the same bytes a plain read answers');
        fs.seek(file, 0);
        fs.readInto(file, 1000, ()=>{});
        const { reads, bytes, callers } = readArrays(module);
        assert.deepEqual([reads, bytes], [3, 1030], 'a read in place is none');
        assert.match(callers[0].caller, /^whole \(.*read-watch\.test\.js:\d+/);
        assert.deepEqual([callers[0].reads, callers[0].bytes, callers[0].largest],
            [1, 1000, 1000]);
        assert.match(callers[1].caller, /^small /);
    });

test('a volume not watched says so, and nothing stands in front of its reads', async t=>{
    const { module, fs, file } = await volume();
    t.after(()=>module.dispose());
    fs.seek(file, 0);
    fs.read(file, 10);
    assert.equal(readArrays(module), 'not measured');
    assert.ok(!String(fs.read).includes('caller'), 'the plain read');
});

test('a read that missed its blocks is its first caller\'s when it is made again', async()=>{
    let here = false;
    const watched = watchReads((_handle, length)=>{
        if (!here)
        {
            throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS' });
        }
        return new Uint8Array(length);
    });
    const handle = {};
    const asks = ()=>watched.read(handle, 8);
    assert.throws(asks, /absent/);
    here = true;
    const again = async()=>{
        await Promise.resolve();
        return watched.read(handle, 8);
    };
    await again();
    const { reads, callers } = watched.diagnostics();
    assert.equal(reads, 1, 'the miss answered none');
    assert.match(callers[0].caller, /^asks /);
});
