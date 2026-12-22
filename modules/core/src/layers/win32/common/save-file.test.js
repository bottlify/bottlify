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

/**
 * A volume with `room` bytes left for its files to grow by: past it a write
 * is refused whole, or `short`, takes what fits. A file in `absent` is one
 * whose bytes are not here: writing over it is a miss.
 *
 * @param {Record<string, Uint8Array>} initial @param {number} room
 * @param {{ short?: boolean, absent?: string[] }} [how]
 */
function volumeWith(initial, room, { short = false, absent = [] } = {}){
    const held = new Map(Object.entries(initial));
    const away = new Set(absent);
    const full = ()=>Object.assign(new Error('full'), { code: 'DISK_FULL' });
    /** @param {string} path */
    const at = path=>/** @type {Uint8Array} */ (held.get(path));
    /** @param {string} path @param {number} size */
    const resize = (path, size)=>{
        const next = new Uint8Array(size);
        next.set(at(path).subarray(0, size));
        room -= size - at(path).length;
        held.set(path, next);
    };
    return { held, files: {
        /** @param {string} path */
        stat: path=>(held.has(path) ? { size: at(path).length } : null),
        /** @param {string} path @param {any} mode */
        open: (path, mode)=>{
            if (!held.has(path) && !mode.create)
            {
                return null;
            }
            held.set(path, mode.truncate || !held.has(path) ? new Uint8Array(0) : at(path));
            return path;
        },
        /** @param {string} path @param {number} offset @param {Uint8Array} bytes */
        write: (path, offset, bytes)=>{
            if (away.has(path))
            {
                throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks: [] });
            }
            const growth = Math.max(0, offset + bytes.length - at(path).length);
            if (growth > room && !short)
            {
                throw full();
            }
            const taken = bytes.length - Math.max(0, growth - room);
            resize(path, Math.max(at(path).length, offset + taken));
            at(path).set(bytes.subarray(0, taken), offset);
            return taken;
        },
        truncate: resize,
        close: ()=>{},
        /** @param {string} path */
        remove: path=>{
            room += held.get(path)?.length ?? 0;
            away.delete(path);
            return held.delete(path);
        },
        /** @param {string} from @param {string} to */
        rename: (from, to)=>{
            held.set(to, at(from));
            return held.delete(from);
        },
    } };
}

for (const how of [{}, { short: true }, { absent: ['a'] }, { short: true, absent: ['a'] }])
{
    test(`a save on a disk that fills at any byte leaves the old file or the new one: ${
        JSON.stringify(how)}`, ()=>{
        for (const [before, after] of [[0, 9], [5, 40], [40, 5], [7, 7], [12, 0]])
        {
            const old = new Uint8Array(before).fill(1);
            const bytes = Uint8Array.from({ length: after }, (_, at)=>at + 2);
            let landed = 0;
            for (let room = 0; room <= after + 1; room++)
            {
                const { held, files } = volumeWith({ a: old.slice() }, room, how);
                const saved = saveFile(files, 'a', bytes);
                assert.deepEqual(held.get('a'), saved ? bytes : old, `${before}-${after}: ${room}`);
                assert.deepEqual([...held.keys()], ['a'], 'nothing left beside it');
                landed += saved ? 1 : 0;
            }
            assert.ok(landed > 0, 'and it is saved where it fits');
        }
        const { held, files } = volumeWith({}, 3, how);
        assert.equal(saveFile(files, 'b', new Uint8Array(4)), false);
        assert.equal(held.size, 0, 'no part of a new one');
    });
}

test('a file not fetched yet is replaced through a name no file of the program has', ()=>{
    const own = Uint8Array.of(9, 9);
    const names = ['a.tmp', 'a.~0', 'a.~1', 'a.~3'];
    const { held, files } = volumeWith({ a: new Uint8Array(3),
        ...Object.fromEntries(names.map(name=>[name, own])) }, 100, { absent: ['a'] });
    assert.equal(saveFile(files, 'a', Uint8Array.of(1, 2)), true);
    assert.deepEqual(held.get('a'), Uint8Array.of(1, 2));
    names.forEach(name=>assert.equal(held.get(name), own, name));
    assert.equal(held.size, names.length + 1);
});

test('the old file goes only once the new one is known to move, and one of them always stays', ()=>{
    const old = Uint8Array.of(7, 7, 7);
    const bytes = Uint8Array.of(1, 2);
    const refused = volumeWith({ a: old }, 100, { absent: ['a'] });
    refused.files.rename = ()=>false;
    assert.equal(saveFile(refused.files, 'a', bytes), null, 'nothing moves here');
    assert.deepEqual([...refused.held], [['a', old]]);

    const locked = volumeWith({ a: old }, 100, { absent: ['a'] });
    const { remove } = locked.files;
    locked.files.remove = path=>path !== 'a' && remove(path);
    assert.equal(saveFile(locked.files, 'a', bytes), null, 'the old one is held open');
    assert.deepEqual([...locked.held], [['a', old]]);

    // A volume that breaks its word between the two moves: the new file stays, and it is said.
    const broken = volumeWith({ a: old }, 100, { absent: ['a'] });
    const { rename } = broken.files;
    broken.files.rename = (from, to)=>to !== 'a' && rename(from, to);
    assert.throws(()=>saveFile(broken.files, 'a', bytes), /a: .* is kept at a\.~1/);
    assert.deepEqual([...broken.held], [['a.~1', bytes]]);
});

test('a save over a real volume at every grain of room left keeps one file or the other', async t=>{
    const files = /** @type {any} */ (createVolume(await filesystemModule.create({ pageFile:
        await testPageFile({ budget: 3 << 20, segmentBytes: 1 << 20, disk: false }) },
    await logHost()), null));
    t.after(()=>filesystemModule.dispose());
    /** @param {string} path */
    const read = path=>{
        const node = files.open(path, { read: true });
        const bytes = files.read(node, 0, 1 << 20);
        files.close(node);
        return bytes;
    };
    let count = 0;
    for (let size = 1 << 20; size >= 256;)
    {
        if (saveFile(files, `C:\\fill${count}`, new Uint8Array(size)))
        {
            count++;
        }
        else
        {
            size >>>= 1;
        }
    }
    const old = new Uint8Array(700).fill(1);
    const next = new Uint8Array(9000).fill(2);
    const seen = new Set();
    for (let freed = 0; freed < 60 && count > 0; freed++)
    {
        files.remove(`C:\\fill${--count}`);
        if (!files.stat('C:\\a') && !saveFile(files, 'C:\\a', old))
        {
            continue;
        }
        const saved = saveFile(files, 'C:\\a', next);
        assert.deepEqual(read('C:\\a'), saved ? next : old);
        seen.add(saved);
        if (saved)
        {
            break;
        }
    }
    assert.ok(seen.has(true), 'saved once there was room');
});
