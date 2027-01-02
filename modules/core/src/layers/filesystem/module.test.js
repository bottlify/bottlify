/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { heldTable } from '../log/internal/metric-names.js';
import { testPageFile } from '../../process/page-file.fixture.js';
import { createFilesystemModule, filesystemModule } from './module.js';
import { PIECE_SIZE } from './internal/memory-store.js';
import { createMemoryStore } from './internal/memory-store.fixture.js';
import { createPageFile } from './internal/page-file.js';
import { pieceSpace } from './internal/page-space.fixture.js';
import { cacheSpace } from '../cache/module.js';
import { buildIso } from './internal/iso/build.js';
import { openIso } from './internal/iso/iso9660.js';
import { createIsoSource } from './internal/iso/source.js';
import { logHost, testRun } from '../log/testing.fixture.js';
import { createMetrics } from '../log/internal/metrics.js';
import { Walked } from '../../system/walked.js';

/** @param {string} text */
const bytes = text=>Uint8Array.from([...text].map(character=>character.charCodeAt(0)));

/** @param {Uint8Array} data */
const text = data=>[...data].map(byte=>String.fromCharCode(byte)).join('');

/** An installation on C:, plus an empty D: for the per-drive rules. */
async function volume(){
    return filesystemModule.create({ pageFile: await testPageFile(),
        drives: {
            C: {
                source: createMemoryStore({
                    'Game\\Setup.EXE': 'binary',
                    'Game\\Data\\Config.WTF': 'source',
                    'Readme.TXT': 'read me',
                }),
                writable: createMemoryStore(),
            },
            D: {},
        },
    }, await logHost());
}

test('the layer is made over its host\'s log, and one made without a host is an error', async()=>{
    const pageFile = await testPageFile();
    await assert.rejects(()=>createFilesystemModule().create({ pageFile }, /** @type {any} */ (
        undefined)), TypeError);
    assert.ok(await createFilesystemModule().create({ pageFile }, await logHost()));
});

test('all open flags survive normalization, in terms no handle can change', async()=>{
    const fs = await volume();
    for (let mask = 0; mask < 64; mask++)
    {
        const access = { read: !!(mask & 1), write: !!(mask & 2), delete: !!(mask & 4) };
        const share = { read: !!(mask & 8), write: !!(mask & 16), delete: !!(mask & 32) };
        const options = { ...access, shareRead: share.read, shareWrite: share.write,
            shareDelete: share.delete };
        const first = fs.open('C:\\Readme.TXT', options);
        assert.ok(first);
        assert.deepEqual(first.access, access);
        assert.deepEqual(first.share, share);
        assert.ok(!('section' in first));
        fs.close(first);
        const second = fs.open('C:\\Readme.TXT', options);
        assert.ok(second);
        assert.ok([second.access, second.share].every(terms=>Object.isFrozen(terms)),
            'shared by the handles that have the same');
        assert.deepEqual(second.access, access);
        assert.deepEqual(second.share, share);
        fs.close(second);
    }
});

test('a module with no configuration still comes up as a volume', async()=>{
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());

    assert.deepEqual(fs.drives(), ['C']);
    assert.equal(fs.currentDirectory(), 'C:\\');
    fs.createDirectory('C:\\Save');
    const handle = fs.open('C:\\Save\\slot.dat',
        { write: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, bytes('slot'));
    fs.close(handle);

    assert.equal(fs.stat('c:/save/SLOT.DAT')?.size, 4);
    await filesystemModule.dispose();
});

test('an empty directory a program made is exported, one holding something is not', async()=>{
    // A list of files cannot say Settings\Profiles exists, and a program that
    // later creates Settings\Profiles\Default relies on it: CreateDirectory
    // does not make parents.
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    fs.createDirectory('C:\\Game');
    fs.createDirectory('C:\\Game\\Settings');
    fs.createDirectory('C:\\Game\\Settings\\Profiles');
    fs.createDirectory('C:\\Game\\Logs');
    const handle = fs.open('C:\\Game\\Logs\\log.txt',
        { write: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, bytes('log'));
    fs.close(handle);

    assert.deepEqual(fs.exportDirectories(), ['C:\\Game\\Settings\\Profiles']);
    assert.deepEqual(fs.exportDirectories('D'), []);
    await filesystemModule.dispose();
    assert.deepEqual(fs.exportDirectories(), []);
});

test('a junction\'s files are exported under its name for a reader that keeps no links',
    async()=>{
        // A bottle keeps no junctions: the .NET Framework's assembly cache,
        // whose GAC folder stands for a WinSxS one, goes into it as copies.
        const fs = await filesystemModule.create({ pageFile: await testPageFile() },
            await logHost());
        fs.createDirectory('C:\\SxS');
        fs.createDirectory('C:\\SxS\\Lib');
        const handle = fs.open('C:\\SxS\\Lib\\a.dll',
            { write: true, disposition: fs.Disposition.CREATE_NEW });
        fs.write(handle, bytes('lib'));
        fs.close(handle);
        fs.createDirectory('C:\\Gac');
        fs.setReparse('C:\\Gac', { tag: 0xa0000003, data: null, target: 'C:\\SxS\\Lib' });

        const paths = (/** @type {any} */ files)=>files.map((/** @type {any} */ one)=>one.path)
            .sort();
        assert.deepEqual(paths(fs.export()), ['C:\\SxS\\Lib\\a.dll'], 'once, where it is kept');
        const every = fs.export(undefined, { everyName: true });
        assert.deepEqual(paths(every), ['C:\\Gac\\a.dll', 'C:\\SxS\\Lib\\a.dll']);
        assert.equal(new TextDecoder().decode(every.find((/** @type {any} */ one)=>
            one.path === 'C:\\Gac\\a.dll')?.bytes), 'lib');
        await filesystemModule.dispose();
    });

test('a file written in one case is found in another and listed in its own', async()=>{
    const fs = await volume();

    const handle = fs.open('C:\\Game\\Config.WTF',
        { write: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, bytes('written'));
    fs.close(handle);

    const reopened = fs.open('c:\\game\\config.wtf');
    assert.equal(text(fs.read(reopened, 32)), 'written');
    fs.close(reopened);

    assert.deepEqual(fs.list('C:\\GAME').map((/** @type {any} */ e)=>e.name).sort(),
        ['Config.WTF', 'Data', 'Setup.EXE']);
    await filesystemModule.dispose();
});

test('a relative path follows the current directory of its drive', async()=>{
    const fs = await volume();

    fs.setCurrentDirectory('C:\\Game\\Data');
    assert.equal(fs.currentDirectory(), 'C:\\Game\\Data');
    assert.equal(fs.stat('Config.WTF')?.size, 6);
    assert.equal(fs.stat('..\\Setup.EXE')?.size, 6);
    assert.equal(fs.stat('..\\..\\..\\..\\Readme.TXT')?.size, 7,
        'and cannot be walked off the top of the drive');

    // Changing to D: leaves C:'s directory where it was.
    fs.setCurrentDirectory('D:\\');
    assert.equal(fs.currentDirectory(), 'D:\\');
    assert.equal(fs.stat('C:Config.WTF')?.size, 6);

    assert.throws(()=>fs.setCurrentDirectory('C:\\Nowhere'), { code: 'PATH_NOT_FOUND' });
    assert.throws(()=>fs.setCurrentDirectory('C:\\Readme.TXT'), { code: 'NOT_A_DIRECTORY' });
    await filesystemModule.dispose();
});

test('the current directory is held open: not removed or renamed until another is current',
    async()=>{
        const fs = await volume();
        fs.createDirectory('C:\\Held');
        fs.createDirectory('D:\\Remembered');
        fs.setCurrentDirectory('D:\\Remembered');
        fs.setCurrentDirectory('C:\\Held');

        assert.throws(()=>fs.removeDirectory('c:\\held'), { code: 'SHARING_VIOLATION' });
        assert.throws(()=>fs.mayRemove('C:\\HELD'), { code: 'SHARING_VIOLATION' });
        assert.throws(()=>fs.rename('C:\\Held', 'C:\\Moved'), { code: 'SHARING_VIOLATION' });
        assert.ok(fs.stat('C:\\Held')?.directory, 'and nothing moved on the way');
        fs.removeDirectory('D:\\Remembered');
        assert.equal(fs.stat('D:\\Remembered'), null, 'another drive\'s is only remembered');

        fs.setCurrentDirectory('C:\\');
        fs.removeDirectory('C:\\Held');
        assert.equal(fs.stat('C:\\Held'), null);
        await filesystemModule.dispose();
    });

test('drives do not see each other', async()=>{
    const fs = await volume();

    assert.deepEqual(fs.drives(), ['C', 'D']);
    assert.equal(fs.stat('D:\\Readme.TXT'), null);
    assert.throws(()=>fs.stat('Z:\\x'), { code: 'NO_SUCH_DRIVE' });
    await filesystemModule.dispose();
});

test('a file moved to another drive is written from where its source holds it', async()=>{
    // No chunk of its own between the two drives: each piece is written as
    // the source hands it.
    const source = createMemoryStore({ 'Save.DAT': 'a save moved to D:' });
    source.read = ()=>assert.fail('read into an array of its own');
    const fs = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { source, writable: createMemoryStore() }, D: {} } }, await logHost());

    fs.rename('C:\\Save.DAT', 'D:\\Save.DAT');

    const moved = fs.open('D:\\Save.DAT', { read: true });
    const out = new Uint8Array(64);
    const count = fs.readInto(moved, out.length,
        (/** @type {Uint8Array} */ piece, /** @type {number} */ at)=>out.set(piece, at));
    fs.close(moved);
    assert.equal(text(out.subarray(0, count)), 'a save moved to D:');
    assert.equal(fs.stat('C:\\Save.DAT'), null);
    await filesystemModule.dispose();
});

test('a search path enumerates with its own pattern', async()=>{
    const fs = await volume();

    assert.deepEqual(fs.list('C:\\Game\\*.exe').map((/** @type {any} */ e)=>e.name),
        ['Setup.EXE']);
    assert.deepEqual(fs.list('C:\\Game\\*.').map((/** @type {any} */ e)=>e.name), ['Data']);
    assert.deepEqual(fs.list('C:\\', '*.txt').map((/** @type {any} */ e)=>e.path),
        ['C:\\Readme.TXT']);
    await filesystemModule.dispose();
});

test('a wildcard is refused everywhere except enumeration', async()=>{
    const fs = await volume();

    assert.equal(fs.resolve('C:\\Game\\*.exe').wildcard, true);
    assert.throws(()=>fs.open('C:\\Game\\*.exe'), { code: 'INVALID_PATH' });
    assert.throws(()=>fs.stat('C:\\Game\\*.exe'), { code: 'INVALID_PATH' });
    assert.throws(()=>fs.deleteFile('C:\\Game\\*'), { code: 'INVALID_PATH' });
    await filesystemModule.dispose();
});

test('a device is reported rather than opened as a file', async()=>{
    const fs = await volume();

    assert.equal(fs.resolve('NUL').device, 'NUL');
    assert.equal(fs.resolve('C:\\Game\\lpt1').device, 'LPT1');
    // The caller routes on resolve; anything that would touch the volume says
    // plainly that there is no file here to touch.
    assert.throws(()=>fs.open('NUL', { write: true }),
        (/** @type {any} */ error)=>error.code === 'IS_DEVICE' && error.device === 'NUL');
    assert.equal(fs.stat('C:\\Game\\Setup.EXE')?.size, 6, 'and no file called NUL was created');
    await filesystemModule.dispose();
});

test('a bundle mounted on a drive goes under what is already written there', async()=>{
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    fs.createDirectory('C:\\WINDOWS');
    fs.mount('C', { source: createMemoryStore({ 'App\\Game.exe': 'binary' }) });

    assert.equal(fs.stat('C:\\WINDOWS')?.directory, true, 'the machine directory is still there');
    assert.equal(fs.stat('C:\\App\\Game.exe')?.size, 6, 'and the bundle beside it');
    await filesystemModule.dispose();
});

test('the source survives everything the program does to it', async()=>{
    const source = createMemoryStore({ 'Game\\Setup.EXE': 'binary' });
    const fs = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { source } } }, await logHost());

    const handle = fs.open('C:\\Game\\Setup.EXE', { write: true });
    fs.seek(handle, 6, fs.SeekFrom.BEGIN);
    fs.write(handle, bytes('!'));
    fs.close(handle);
    fs.deleteFile('C:\\Game\\Setup.EXE');

    assert.equal(fs.stat('C:\\Game\\Setup.EXE'), null);
    assert.deepEqual(fs.list('C:\\Game'), [], 'the deletion outlives the source');
    assert.equal(source.stat('Game\\Setup.EXE')?.size, 6, 'and the source is untouched');
    await filesystemModule.dispose();
});

test('a read asks the source for what was asked of it, once, and nothing more', async()=>{
    // The cost of a read is whatever the source charges for the bytes: for a
    // bundle that is a block fetched and decompressed, and a program streaming
    // its art is waiting inside the call. So the layer above it must not add a
    // second read, a wider read, or a read of the whole file to slice from --
    // each of which is invisible against a fast source and multiplies a slow
    // one by the size of the file.
    const held = createMemoryStore({ 'Game\\Art.mpq': 'abcdefghijklmnopqrstuvwxyz' });
    /** @type {{ offset: number, length: number }[]} */
    const asked = [];
    const source = {
        list: ()=>held.list(),
        /** @param {string} path */
        stat: path=>held.stat(path),
        /** @param {string} path @param {number} offset @param {number} length */
        read(path, offset, length){
            asked.push({ offset, length });
            return held.read(path, offset, length);
        },
    };
    const fs = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { source } } }, await logHost());

    const handle = fs.open('C:\\Game\\Art.mpq');
    fs.seek(handle, 4, fs.SeekFrom.BEGIN);
    assert.equal(text(fs.read(handle, 6)), 'efghij');
    assert.deepEqual(asked, [{ offset: 4, length: 6 }], 'one read, exactly the range wanted');

    // Reading off the end is shortened before the source sees it, not after:
    // a source asked for more than the file holds may pay for the whole tail.
    fs.seek(handle, 24, fs.SeekFrom.BEGIN);
    assert.equal(text(fs.read(handle, 1000)), 'yz');
    assert.deepEqual(asked[1], { offset: 24, length: 2 });
    // And a read that lands past the end asks for nothing at all.
    assert.equal(fs.read(handle, 16).length, 0);
    assert.equal(asked.length, 2, 'end of file is not a read');

    fs.close(handle);
    await filesystemModule.dispose();
});

test('diagnostics answer before and after the volume exists', async()=>{
    await filesystemModule.dispose();
    assert.deepEqual(filesystemModule.diagnostics(),
        { name: 'filesystem', version: '0.1.0', status: 'created', metrics: {} });

    const fs = await volume();
    fs.setCurrentDirectory('C:\\Game');
    const handle = fs.open('C:\\Readme.TXT');

    const report = /** @type {any} */ (filesystemModule.diagnostics());
    assert.equal(report.status, 'ready');
    assert.equal(report.metrics.current, 'C:\\Game');
    assert.equal(report.metrics.handles.open, 1);
    assert.equal(report.metrics.volumes['C:'].files, 3);
    assert.equal(report.metrics.volumes['D:'].layered, false);

    fs.close(handle);
    await filesystemModule.dispose();
});

test('a second instance in one realm does not take the first one\'s volume', async()=>{
    // A process replacement runs `create()` again in the same realm, and the
    // plan for two machines in one worker needs two volumes at once. The
    // drives, the open files and the current directory belong to the
    // instance, so the first one's api keeps acting on the first one's
    // volume however many times create() runs after.
    const first = await volume();
    first.setCurrentDirectory('C:\\Game');
    first.createDirectory('C:\\FirstOnly');

    const second = await filesystemModule.create({ pageFile: await testPageFile() },
        await logHost());

    assert.equal(first.currentDirectory(), 'C:\\Game');
    assert.equal(first.stat('C:\\FirstOnly')?.directory, true);
    assert.equal(second.currentDirectory(), 'C:\\');
    assert.equal(second.stat('C:\\FirstOnly'), null, 'the second volume never saw it');

    await filesystemModule.dispose();
});

test('a disposed volume answers not found rather than throwing', async()=>{
    // A host call that was in flight when the machine was disposed retires
    // afterwards and touches the volume. Every method has to answer the way
    // it would for a file that is not there -- never dereferencing what
    // disposal took away.
    const fs = await volume();
    const handle = fs.open('C:\\Readme.TXT');

    await filesystemModule.dispose();

    assert.deepEqual(fs.drives(), []);
    assert.equal(fs.currentDirectory(), '');
    assert.equal(fs.stat('C:\\Readme.TXT'), null);
    assert.deepEqual(fs.list('C:\\'), []);
    assert.equal(fs.open('C:\\Readme.TXT'), null);
    assert.deepEqual(fs.openFiles(), []);
    assert.equal(fs.read(handle, 8).length, 0);
    assert.equal(fs.write(handle, bytes('x')), 0);
    assert.equal(fs.position(handle), 0);
    assert.equal(fs.size(handle), 0);
    assert.equal(fs.createDirectory('C:\\X'), false);
    assert.deepEqual(fs.export(), []);
    assert.equal(fs.apply([]), 0);
    assert.deepEqual(fs.resolve('C:\\Readme.TXT'),
        { drive: '', components: [], device: null, wildcard: false, path: '' });

    assert.doesNotThrow(()=>fs.setCurrentDirectory('C:\\Game'));
    assert.doesNotThrow(()=>fs.setModified('C:\\Readme.TXT', 0));
    assert.doesNotThrow(()=>fs.removeDirectory('C:\\Game'));
    assert.doesNotThrow(()=>fs.deleteFile('C:\\Readme.TXT'));
    assert.doesNotThrow(()=>fs.rename('C:\\Readme.TXT', 'C:\\Other.TXT'));
    assert.doesNotThrow(()=>fs.seek(handle, 0));
    assert.doesNotThrow(()=>fs.setEndOfFile(handle));
    assert.doesNotThrow(()=>fs.close(handle));
    assert.doesNotThrow(()=>fs.mount('D', {}));
    assert.doesNotThrow(()=>fs.onChanged(()=>{}));
});

test('a bundle\'s file renamed, linked, written and cut by one process is the same file to'
    + ' another that has it open, its pieces the bundle\'s still', async()=>{
    const whole = new Uint8Array(3 * PIECE_SIZE + 9).map((_, at)=>(at * 7) & 0xff);
    const held = createMemoryStore({ 'big.pak': whole });
    let read = 0;
    const shared = { drives: new Map(), volumes: new Map(), writables: new Map(),
        watchers: new Walked(), pageFile: await testPageFile() };
    const layers = [createFilesystemModule(), createFilesystemModule()];
    const [first, second] = /** @type {any[]} */ (await Promise.all(layers.map(async layer=>
        layer.create({ volume: shared }, await logHost()))));
    first.mount('C', { source: { ...held,
        /** @param {string} path @param {number} at @param {number} length @param {any} put */
        readInto(path, at, length, put){
            read += length;
            return held.readInto?.(path, at, length, put);
        } } });
    const everyone = { read: true, write: true, shareRead: true, shareWrite: true,
        shareDelete: true };
    const open = second.open('C:\\big.pak', everyone);
    /** @param {any} fs @param {any} file @param {number} at @param {number} length */
    const readAt = (fs, file, at, length)=>{
        fs.seek(file, at);
        return [...fs.read(file, length)];
    };

    first.rename('C:\\big.pak', 'C:\\moved.pak');
    first.link('C:\\second.pak', 'C:\\moved.pak');
    assert.equal(read, 0, 'neither reads the file');
    assert.deepEqual(readAt(second, open, 2 * PIECE_SIZE, 3), [...whole.subarray(2 * PIECE_SIZE,
        2 * PIECE_SIZE + 3)], 'open by its old name');
    // Written through the handle opened before, read by the new name, and the other way.
    second.seek(open, PIECE_SIZE + 1);
    second.write(open, Uint8Array.of(255, 254));
    const linked = first.open('C:\\second.pak', everyone);
    assert.deepEqual(readAt(first, linked, PIECE_SIZE, 4),
        [whole[PIECE_SIZE], 255, 254, whole[PIECE_SIZE + 3]]);
    first.seek(linked, 2 * PIECE_SIZE + 5);
    first.setEndOfFile(linked);
    assert.equal(second.stat('C:\\moved.pak').size, 2 * PIECE_SIZE + 5, 'cut for both');
    first.seek(linked, 2 * PIECE_SIZE + 8);
    first.write(linked, Uint8Array.of(9));
    assert.deepEqual(readAt(second, open, 2 * PIECE_SIZE + 3, 9),
        [...whole.subarray(2 * PIECE_SIZE + 3, 2 * PIECE_SIZE + 5), 0, 0, 0, 9],
        'grown again by the other: zeroes past the cut');
    // The name that owns the bytes goes; the other keeps them.
    first.close(linked);
    second.close(open);
    first.deleteFile('C:\\moved.pak');
    const left = second.open('C:\\second.pak', everyone);
    assert.deepEqual(readAt(second, left, 7, 3), [...whole.subarray(7, 10)]);
    second.close(left);
    assert.equal(first.stat('C:\\big.pak'), null);
    assert.ok(read < PIECE_SIZE + 64, 'one piece brought in, for the write');
    await Promise.all(layers.map(layer=>layer.dispose()));
});

test('a rename moves a file, whichever layer holds it', async()=>{
    // An installer unpacks every file under a temporary name and renames it,
    // a gigabyte at a time; a copy was seconds of the install for each.
    const writable = createMemoryStore();
    let written = 0;
    const counting = {
        ...writable,
        /** @param {string} path @param {number} offset @param {Uint8Array} data */
        write: (path, offset, data)=>{
            written += data.length;
            writable.write(path, offset, data);
        },
    };
    const fs = await filesystemModule.create({ pageFile: await testPageFile(), drives: { C: {
        source: createMemoryStore({ 'Game\\Setup.EXE': 'binary' }),
        writable: counting,
    } } }, await logHost());
    fs.createDirectory('C:\\Temp');
    const handle = fs.open('C:\\Temp\\~GLH0000.TMP',
        { write: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, new Uint8Array(1 << 20).fill(7));
    fs.close(handle);
    fs.setModified('C:\\Temp\\~GLH0000.TMP', Date.UTC(2004, 11, 21));
    written = 0;

    fs.createDirectory('C:\\Steam');
    fs.rename('C:\\Temp\\~GLH0000.TMP', 'C:\\Steam\\Content.gcf');
    assert.equal(written, 0, 'not a byte copied');
    assert.equal(fs.stat('C:\\Temp\\~GLH0000.TMP'), null, 'the old name is gone');
    const moved = fs.stat('c:\\steam\\content.GCF');
    assert.equal(moved?.size, 1 << 20);
    assert.equal(moved?.name, 'Content.gcf', 'spelt as it was renamed to');
    assert.equal(moved?.modified, Date.UTC(2004, 11, 21), 'and as old as it was');
    const reopened = fs.open('C:\\Steam\\Content.gcf');
    assert.deepEqual([...fs.read(reopened, 3)], [7, 7, 7]);
    fs.close(reopened);
    assert.deepEqual(fs.list('C:\\Temp'), []);

    fs.rename('C:\\Game\\Setup.EXE', 'C:\\Game\\Setup.old');
    assert.equal(written, 0, 'what the source holds is laid over it');
    assert.equal(fs.stat('C:\\Game\\Setup.EXE'), null, 'and its name does not come back');
    assert.throws(()=>fs.rename('C:\\Steam\\Content.gcf', 'C:\\Game\\Setup.old'),
        /already exists/);
    assert.equal(fs.stat('C:\\Steam\\Content.gcf')?.size, 1 << 20,
        'a refused move moves nothing');
    await filesystemModule.dispose();
});

test('a file renamed while open is still the file its handles have', async()=>{
    // An NGen worker writes a native image, renames it into the cache while
    // its handle is open and asks that handle the image's size: Windows
    // answers the file's, under its new name.
    const fs = await filesystemModule.create({ pageFile: await testPageFile(), drives: { C: {
        source: createMemoryStore({}), writable: createMemoryStore() } } }, await logHost());
    fs.createDirectory('C:\\Temp');
    fs.createDirectory('C:\\Cache');
    const handle = fs.open('C:\\Temp\\image.tmp', { read: true, write: true,
        shareDelete: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, new Uint8Array(100).fill(9));
    fs.rename('C:\\Temp\\image.tmp', 'C:\\Cache\\image.dll');
    assert.equal(fs.size(handle), 100, 'the size of the file it names');
    fs.write(handle, Uint8Array.of(1, 2));
    assert.equal(fs.stat('C:\\Cache\\image.dll')?.size, 102, 'a write reaches it there');
    assert.equal(fs.stat('C:\\Temp\\image.tmp'), null, 'and nothing comes back at the old name');
    assert.throws(()=>fs.open('C:\\Cache\\image.dll', { write: true }), /incompatible/,
        'its open still settles who else may open it');
    fs.close(handle);
    assert.doesNotThrow(()=>fs.close(fs.open('C:\\Cache\\image.dll', { write: true })));
    await filesystemModule.dispose();
});

test('what one volume exports another takes as the same pieces, bytes made when read', async()=>{
    const first = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: {} } }, await logHost());
    first.createDirectory('C:\\Steam');
    const handle = first.open('C:\\Steam\\content.gcf',
        { write: true, disposition: first.Disposition.CREATE_NEW });
    first.write(handle, new Uint8Array((3 << 20) + 1).fill(3));
    first.close(handle);
    const exported = first.export();
    await filesystemModule.dispose();

    const writable = createMemoryStore();
    let written = 0;
    const counting = {
        ...writable,
        /** @param {string} path @param {number} offset @param {Uint8Array} data */
        write: (path, offset, data)=>{
            written += data.length;
            writable.write(path, offset, data);
        },
    };
    const second = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { writable: counting } } }, await logHost());
    assert.equal(second.apply(exported), 1);
    assert.equal(written, 0, 'not copied');
    assert.equal(second.stat('C:\\Steam\\content.gcf')?.size, (3 << 20) + 1);
    assert.equal(Object.keys(exported[0]).join(), 'path,bytes',
        'the pieces do not travel in a copy');
    assert.equal(exported[0].bytes.length, (3 << 20) + 1, 'the bytes, made when asked for');
    assert.equal(exported[0].bytes, exported[0].bytes, 'once');
    await filesystemModule.dispose();
});

test('diagnostics answers for the live instance', async()=>{
    await volume();
    const second = await filesystemModule.create({ pageFile: await testPageFile() },
        await logHost());
    second.setCurrentDirectory('C:\\');

    const report = /** @type {any} */ (filesystemModule.diagnostics());
    assert.equal(report.status, 'ready');
    assert.equal(report.metrics.current, 'C:\\');
    assert.deepEqual(Object.keys(report.metrics.volumes), ['C:'],
        'the live instance mounts one drive, whatever the one before it mounted');
    await filesystemModule.dispose();
});

/** A disc image mounted as D:, beside an ordinary C:. */
async function withDisc(){
    const image = buildIso({
        label: 'DEMO',
        files: {
            'AUTORUN.INF': '[autorun]\r\nopen=Setup.exe\r\n',
            'Setup.exe': 'MZ setup',
            'Data/Big Cabinet.cab': 'cabinet',
            'Hidden.dat': 'h',
        },
        hidden: ['Hidden.dat'],
    });
    const iso = await openIso((offset, length)=>image.subarray(offset, offset + length));
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    fs.mount('D', {
        source: createIsoSource(iso),
        readOnly: true,
        volume: { kind: 'cdrom', label: iso.volume.label, serial: iso.volume.serial },
    });
    return fs;
}

test('a disc is a drive of its own that reads like any other', async()=>{
    const fs = await withDisc();
    assert.deepEqual(fs.drives(), ['C', 'D']);
    assert.deepEqual(fs.list('D:\\*').map((/** @type {any} */ entry)=>entry.name).sort(),
        ['AUTORUN.INF', 'Data', 'Hidden.dat', 'Setup.exe']);
    const handle = fs.open('d:\\data\\big cabinet.CAB');
    assert.equal(text(fs.read(handle, 100)), 'cabinet');
    fs.close(handle);
    fs.setCurrentDirectory('D:\\');
    assert.equal(fs.currentDirectory(), 'D:\\');
    assert.equal(fs.stat('Setup.exe')?.readOnly, true);
    assert.equal(fs.stat('Hidden.dat')?.hidden, true);
    assert.equal(fs.stat('Setup.exe')?.hidden, false);
    // The disc's own recording time, rather than the date a source file
    // nobody recorded one for carries.
    assert.equal(fs.stat('Setup.exe')?.modified, Date.UTC(2001, 1, 3, 4, 5, 6));
    assert.equal(fs.stat('C:\\')?.readOnly, false);
    assert.deepEqual(fs.volume('d:'), { kind: 'cdrom', label: 'DEMO',
        serial: fs.volume('D').serial, readOnly: true });
    assert.deepEqual(fs.volume('C'), { readOnly: false });
    assert.equal(fs.volume('Q'), null);
    await filesystemModule.dispose();
});

test('nothing on a disc can be written, made or removed', async()=>{
    const fs = await withDisc();
    const refused = { code: 'WRITE_PROTECTED' };
    assert.throws(()=>fs.open('D:\\Setup.exe', { write: true }), refused);
    // The device refuses the access, so a name that is not there is refused the same way.
    assert.throws(()=>fs.open('D:\\missing.txt', { write: true }), refused);
    assert.throws(()=>fs.open('D:\\new.txt',
        { disposition: fs.Disposition.CREATE_NEW }), refused);
    assert.throws(()=>fs.open('D:\\Setup.exe',
        { disposition: fs.Disposition.CREATE_ALWAYS }), refused);
    assert.throws(()=>fs.createDirectory('D:\\Saves'), refused);
    assert.throws(()=>fs.deleteFile('D:\\Setup.exe'), refused);
    assert.throws(()=>fs.removeDirectory('D:\\Data'), refused);
    assert.throws(()=>fs.rename('D:\\Setup.exe', 'D:\\Other.exe'), refused);
    assert.throws(()=>fs.setModified('D:\\Setup.exe', 0), refused);
    assert.throws(()=>fs.apply([{ path: 'D:\\x.txt', bytes: bytes('x') }]), refused);
    // Opening to read an existing file, whatever the disposition says of a
    // missing one, is still a read.
    const handle = fs.open('D:\\Setup.exe', { disposition: fs.Disposition.OPEN_ALWAYS });
    assert.equal(text(fs.read(handle, 2)), 'MZ');
    fs.close(handle);
    // Moving a file off the disc copies it; the original stays where it is.
    assert.throws(()=>fs.rename('D:\\AUTORUN.INF', 'C:\\autorun.inf'), refused);
    assert.ok(fs.stat('D:\\AUTORUN.INF'));
    assert.deepEqual(fs.export('D'), []);
    await filesystemModule.dispose();
});

test('a file handed from one volume to another is the same bytes until either writes it',
    async()=>{
        // A copy per process made an installer that starts several processes
        // hold its extracted archives once for every one of them.
        const at = (/** @type {string[]} */ ...parts)=>['C:', ...parts].join(String.fromCharCode(92));
        const ours = await volume();
        const theirs = await volume();
        const handle = ours.open(at('data1.cab'),
            { write: true, disposition: ours.Disposition.CREATE_NEW });
        ours.write(handle, bytes('archive'));
        ours.close(handle);

        const [exported] = ours.export('C');
        theirs.apply([exported]);
        const [again] = theirs.export('C');
        assert.ok(exported.contents?.pieces[0]);
        assert.equal(again.contents?.pieces[0], exported.contents?.pieces[0],
            'not copied on the way');

        const writing = theirs.open(at('data1.cab'), { write: true });
        theirs.write(writing, bytes('X'));
        theirs.close(writing);
        const read = (/** @type {any} */ side)=>{
            const reading = side.open(at('data1.cab'), { read: true });
            const got = text(side.read(reading, 64));
            side.close(reading);
            return got;
        };
        assert.equal(read(theirs), 'Xrchive');
        assert.equal(read(ours), 'archive', 'a write copies first');

        const mine = ours.open(at('data1.cab'), { write: true });
        ours.write(mine, bytes('Y'));
        ours.close(mine);
        assert.equal(read(ours), 'Yrchive');
        assert.equal(read(theirs), 'Xrchive', 'and so does the side that handed them over');
        await filesystemModule.dispose();
    });

test('what changed after a generation is named, and what a quiet apply put in is not',
    async()=>{
        const fs = await volume();
        const at = (/** @type {string[]} */ ...parts)=>['C:', ...parts].join(String.fromCharCode(92));
        fs.createDirectory(at('Save'));
        const start = fs.generation();
        const handle = fs.open(at('Save', 'slot.dat'),
            { write: true, disposition: fs.Disposition.CREATE_NEW });
        fs.write(handle, bytes('slot'));
        fs.close(handle);
        const changed = fs.changesSince(start);
        assert.deepEqual(changed.map((/** @type {any} */ file)=>[file.path, text(file.bytes ?? [])]),
            [[at('Save', 'slot.dat'), 'slot']]);

        const mark = fs.generation();
        fs.apply([{ path: at('Save', 'other.dat'), bytes: bytes('theirs') }], { quiet: true });
        assert.deepEqual(fs.changesSince(mark), [], 'another copy of the volume wrote that');
        assert.equal(fs.stat(at('Save', 'other.dat'))?.size, 6);

        fs.deleteFile(at('Save', 'slot.dat'));
        assert.deepEqual(fs.changesSince(mark), [{ path: at('Save', 'slot.dat'), delete: true }]);
        await filesystemModule.dispose();
    });

test('a file written and then numbered in one turn is announced as written', async()=>{
    const fs = await volume();
    /** @type {any[]} */
    const heard = [];
    fs.onChanged((/** @type {any[]} */ changes)=>heard.push(...changes));
    const handle = fs.open('C:\\slot.dat', { write: true,
        disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, bytes('slot'));
    fs.close(handle);
    fs.fileId('C:\\slot.dat');
    await Promise.resolve();
    assert.deepEqual(heard, [{ path: 'C:\\slot.dat', kind: 'written' }]);
    await filesystemModule.dispose();
});

/** Two processes on one run's volume, each with its own instance of the layer. */
async function twoProcesses(){
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked() };
    const first = createFilesystemModule();
    const second = createFilesystemModule();
    const one = await first.create({ volume: run }, await logHost());
    const other = await second.create({ volume: run }, await logHost());
    one.createDirectory('C:\\Save');
    return { one, other, first, second };
}

test('a file one process opened on terms that share nothing is refused to another process',
    async()=>{
        const { one, other, first, second } = await twoProcesses();
        const kept = one.open('C:\\Save\\x.dat', { write: true, shareRead: false,
            disposition: one.Disposition.CREATE_NEW });
        // CreateFile's sharing is the system's, not a process's: a save file
        // a program holds open exclusively is not written behind its back.
        assert.throws(()=>other.open('C:\\save\\X.DAT', { write: true }),
            (/** @type {any} */ e)=>e.code === 'SHARING_VIOLATION');
        assert.throws(()=>other.open('C:\\Save\\x.dat', { read: true }),
            (/** @type {any} */ e)=>e.code === 'SHARING_VIOLATION');
        // A handle the first process handed on is the file it holds: no new
        // terms, so nothing to refuse.
        other.close(other.open('C:\\Save\\x.dat', { write: true, inherited: true }));
        one.close(kept);
        other.close(other.open('C:\\Save\\x.dat', { write: true }));

        // A process that ends lets go of what it held, as Windows closes its handles.
        one.open('C:\\Save\\x.dat', { write: true, shareRead: false });
        await first.dispose();
        other.close(other.open('C:\\Save\\x.dat', { write: true }));
        await second.dispose();
    });

test('a batch over a file any process holds open is refused whole, from either process',
    async()=>{
        const { one, other, first, second } = await twoProcesses();
        const kept = one.open('C:\\Save\\x.dat', { write: true,
            disposition: one.Disposition.CREATE_NEW });
        one.write(kept, bytes('mine'));
        for (const side of [one, other])
        {
            assert.throws(()=>side.apply([{ path: 'C:\\Save\\new.dat', bytes: bytes('n') },
                { path: 'C:\\SAVE\\x.dat', bytes: bytes('theirs') }]),
            (/** @type {any} */ e)=>e.code === 'SHARING_VIOLATION');
            assert.equal(side.stat('C:\\Save\\new.dat'), null, 'nothing of it applied');
        }
        one.close(kept);
        assert.equal(other.apply([{ path: 'C:\\Save\\x.dat', bytes: bytes('theirs') }]), 1);
        await first.dispose();
        await second.dispose();
    });

test('a name the tree lists and its store has nothing at is left out of an export, and said'
    + ' once', async()=>{
    const writable = createMemoryStore();
    /** @type {string[]} */
    const warned = [];
    const host = { requireApi: (/** @type {string} */ name)=>(name === 'log'
        ? { metrics: createMetrics(testRun),
            warn: (/** @type {string} */ category, /** @type {string} */ message)=>
                warned.push(`${category}: ${message}`) } : null) };
    const fs = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { writable } } }, host);
    for (const name of ['kept.txt', 'gone.sys'])
    {
        const handle = fs.open(`C:\\${name}`, { write: true,
            disposition: fs.Disposition.CREATE_NEW });
        fs.write(handle, bytes(name));
        fs.close(handle);
    }
    // The store loses the file behind the tree's back.
    writable.remove('gone.sys');
    assert.deepEqual(fs.export().map((/** @type {any} */ file)=>file.path), ['C:\\kept.txt']);
    assert.deepEqual(fs.export().map((/** @type {any} */ file)=>text(file.bytes)), ['kept.txt']);
    assert.deepEqual(warned, ['filesystem: "C:\\gone.sys" is listed and has nothing to read:'
        + ' left out of what was exported']);
    await filesystemModule.dispose();
});

test('a bundle mounted over the machine\'s own directories under another spelling: a file made'
    + ' in one is written, read, exported and deleted', async()=>{
    // The order a run takes: kernel32 makes C:\WINDOWS\TEMP when it comes up,
    // before the bundle is mounted; the bundle spells the directory Windows.
    // A driver a system-information tool extracts to %TEMP% was refused by
    // the store, left a name the tree held as written, and threw at export.
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile() }, await logHost());
    fs.createDirectory('C:\\WINDOWS');
    fs.createDirectory('C:\\WINDOWS\\TEMP');
    fs.mount('C', { source: createMemoryStore({ 'Windows\\system32\\kernel32.dll': 'MZ' }) });

    const path = 'C:\\WINDOWS\\TEMP\\cpuz149_x32.sys';
    const handle = fs.open(path, { write: true, disposition: fs.Disposition.CREATE_ALWAYS });
    fs.write(handle, bytes('driver'));
    fs.close(handle);
    const again = fs.open(path, { write: true, disposition: fs.Disposition.CREATE_ALWAYS });
    fs.write(again, bytes('driver2'));
    fs.close(again);

    const reading = fs.open('c:\\windows\\temp\\CPUZ149_X32.SYS', { read: true });
    assert.equal(text(fs.read(reading, 16)), 'driver2');
    fs.close(reading);
    assert.deepEqual(fs.export().map((/** @type {any} */ entry)=>[entry.path, text(entry.bytes)]),
        [['C:\\WINDOWS\\TEMP\\cpuz149_x32.sys', 'driver2']]);
    assert.equal(/** @type {any} */ (layer.diagnostics()).metrics.volumes['C:'].disagreements, 0);

    fs.deleteFile(path);
    assert.equal(fs.stat(path), null);
    assert.deepEqual(fs.export(), []);
    assert.deepEqual(fs.exportDirectories(), ['C:\\WINDOWS\\TEMP']);
    assert.equal(/** @type {any} */ (layer.diagnostics()).metrics.volumes['C:'].disagreements, 0);
    await layer.dispose();
});

test('a directory is not moved into itself: refused, and left where it was', async()=>{
    const fs = await createFilesystemModule().create({ pageFile: await testPageFile() },
        await logHost());
    fs.createDirectory('C:\\Data');
    fs.createDirectory('C:\\Data\\Inner');
    fs.apply([{ path: 'C:\\Data\\save.dat', bytes: bytes('save') }]);

    assert.throws(()=>fs.rename('C:\\Data', 'C:\\DATA\\Inner\\Data'),
        { code: 'SHARING_VIOLATION' });
    assert.throws(()=>fs.rename('C:\\Data', 'c:\\data\\Moved'), { code: 'SHARING_VIOLATION' });
    assert.deepEqual(fs.list('C:\\Data').map((/** @type {any} */ entry)=>entry.name).sort(),
        ['Inner', 'save.dat']);
    fs.rename('C:\\Data', 'C:\\Database');
    assert.equal(fs.stat('C:\\Database\\save.dat')?.size, 4,
        'a name that only begins with the directory\'s is not inside it');
});

test('a folder is moved by itself: not into itself by a junction, and a junction without what it'
    + ' stands for', async()=>{
    const fs = await createFilesystemModule().create({ pageFile: await testPageFile() },
        await logHost());
    const names = (/** @type {string} */ path)=>fs.list(path).map(
        (/** @type {any} */ entry)=>entry.name).sort();
    fs.createDirectory('C:\\Data');
    fs.createDirectory('C:\\Data\\Inner');
    fs.apply([{ path: 'C:\\Data\\save.dat', bytes: bytes('save') }]);
    fs.createDirectory('C:\\Way');
    fs.setReparse('C:\\Way', { tag: 0xa0000003, data: null, target: 'C:\\Data\\Inner' });
    assert.throws(()=>fs.rename('C:\\Data', 'C:\\Way\\Data'), { code: 'SHARING_VIOLATION' });
    assert.deepEqual([names('C:\\Data'), names('C:\\Way')], [['Inner', 'save.dat'], []]);

    fs.setReparse('C:\\Way', { tag: 0xa0000003, data: null, target: 'C:\\Data' });
    fs.rename('C:\\Way', 'C:\\Road');
    assert.equal(fs.stat('C:\\Way'), null);
    assert.equal(fs.stat('C:\\Road').reparseTag, 0xa0000003);
    assert.equal(fs.stat('C:\\Road\\save.dat')?.size, 4);
    assert.deepEqual(names('C:\\Data'), ['Inner', 'save.dat'], 'what it stands for has not moved');
    fs.rename('C:\\Data', 'C:\\Database');
    assert.equal(fs.stat('C:\\Road\\save.dat'), null, 'it stands for the place, not the folder');
});

test('the files opened are published as each is, and one not found is none', async t=>{
    const metrics = createMetrics(testRun);
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile() },
        { requireApi: ()=>({ metrics }) });
    t.after(()=>layer.dispose());
    const counted = metrics.find('filesystem', 'counters');
    assert.equal(counted?.get(0, 0), 0);
    for (let opened = 1; opened <= 3; opened++)
    {
        fs.close(fs.open('C:\\a.tmp', { write: true, disposition: fs.Disposition.OPEN_ALWAYS }));
        assert.throws(()=>fs.open('C:\\none.tmp', { read: true }));
        assert.equal(counted?.get(0, 0), opened);
    }
});

test('a frame counts a shared page file once without building its report', async t=>{
    const metrics = createMetrics(testRun);
    const pageFile = await testPageFile();
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile, drives: { Z: {}, C: {} } },
        { requireApi: ()=>({ metrics }) });
    t.after(()=>layer.dispose());
    const held = metrics.find('filesystem', heldTable('heaps'));
    const handle = fs.open('Z:\\write.tmp',
        { write: true, disposition: fs.Disposition.CREATE_NEW });
    fs.write(handle, bytes('changed'));
    fs.close(handle);
    const made = await bytesPerCall(metrics.sample);
    assert.ok(pageFile.workingBytes() > 0);
    assert.equal(held?.get(0, 0), pageFile.workingBytes());
    assert.ok(made < 24, `${made} bytes a writable layer sample`);
});

test('the writable layer says what it holds, and on a page file holds no more than its pool',
    async()=>{
        const at = (/** @type {string[]} */ ...parts)=>['C:', ...parts].join(String.fromCharCode(92));
        await assert.rejects(createFilesystemModule().create({}, await logHost()), /no page file/,
            'a volume handed no page file has nowhere to keep a write');

        const { keeper, space } = await pieceSpace(cacheSpace, { budget: 4 * PIECE_SIZE });
        const paged = createFilesystemModule();
        const fs = await paged.create({ pageFile: createPageFile(space,
            { workingBytes: PIECE_SIZE }) }, await logHost());
        const handle = fs.open(at('setup.tmp'),
            { write: true, disposition: fs.Disposition.CREATE_NEW });
        // Each piece a half at a time: filled a write at a time, held until put.
        for (let index = 0; index < 8; index++)
        {
            fs.write(handle, new Uint8Array(PIECE_SIZE / 2).fill(index + 1));
            fs.write(handle, new Uint8Array(PIECE_SIZE / 2).fill(index + 1));
        }
        fs.close(handle);
        const report = /** @type {any} */ (paged.diagnostics()).metrics;
        assert.deepEqual(report.bytesHeld, { heaps: { writable: PIECE_SIZE } });
        assert.equal(report.pageFile.put, 7);
        assert.equal(report.pageFile.keptBytes, 7 * PIECE_SIZE, 'the rest are the cache\'s bodies');
        assert.ok(keeper.figures().cooled > 0, 'past its budget, on its disk');
        const reading = fs.open(at('setup.tmp'));
        fs.seek(reading, 3 * PIECE_SIZE + 10);
        assert.deepEqual([...fs.read(reading, 1)], [4], 'read back from the cache\'s disk');
        fs.close(reading);
        await paged.dispose();
    });

test('a directory renamed keeps its number, and the numbers go out and back with the links',
    async()=>{
        const fs = await volume();
        const game = fs.fileId('C:\\Game');
        const setup = fs.fileId('C:\\Game\\Setup.EXE');
        fs.rename('C:\\Game', 'C:\\Moved');
        assert.equal(fs.fileId('C:\\Moved'), game, 'the directory, remade, is the same file');
        assert.equal(fs.fileId('C:\\Moved\\Setup.EXE'), setup, 'and so is what it held');
        assert.equal(fs.pathOfFileId('C:\\', setup), 'C:\\Moved\\Setup.EXE');
        assert.equal(fs.pathOfFileId('D:\\', setup), null, 'a number is its own volume\'s');

        const links = fs.exportLinks();
        const again = await volume();
        again.apply(fs.export(), { saved: true });
        again.applyLinks(links, { saved: true });
        assert.equal(again.fileId('C:\\Moved\\Setup.EXE'), setup, 'the next run, the same number');
        assert.equal(fs.export(undefined, { everyName: true }).filter((/** @type {any} */ file)=>
            /Setup/.test(file.path)).length, 1, 'a number exports no file of its own');
    });
