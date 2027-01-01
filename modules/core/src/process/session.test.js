/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEvents } from '../events.js';
import { createFilesystemModule } from '../layers/filesystem/module.js';
import { FilesUnread } from '../system/files-unread.js';
import { logHost } from '../layers/log/testing.fixture.js';
import { testPageFile } from './page-file.fixture.js';
import { openSession } from './session.js';
import { localStorageSession, opfsSession } from '../storage.js';
import { createArrivals } from '../host/arrivals.js';
import { fakeOpfs } from '../layers/filesystem/internal/opfs.fixture.js';

/** A volume, and a session's options over a provider whose `save` is `save`.
 * @param {(session: any, changes: any[]) => any} save */
async function volumeWith(save){
    const module = createFilesystemModule();
    const filesystem = /** @type {any} */ (await module.create({ pageFile: await testPageFile() },
        await logHost()));
    /** @type {any[]} */
    const said = [];
    return { module, filesystem, said, deps: { filesystem, inherited: false,
        options: /** @type {any} */ ({ storage: { load: async()=>null, save } }),
        events: { emit: (/** @type {string} */ name, /** @type {any} */ what)=>{
            if (name === 'error')
            {
                said.push(what);
            }
        } },
        registry: { toJSON: ()=>({}), onChanged: ()=>()=>{} } },
    /** @param {string} path @param {number} [byte] */
    write: async(path, byte = 1)=>{
        const handle = filesystem.open(path,
            { write: true, disposition: filesystem.Disposition.CREATE_ALWAYS });
        filesystem.write(handle, Uint8Array.of(byte));
        filesystem.close(handle);
        // Announced at the end of the turn it was written in.
        await new Promise(resolve=>setTimeout(resolve));
    } };
}

/** @param {() => boolean} there */
const until = async there=>{
    while (!there())
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};

test('what a program wrote while a save was under way is saved as its machine goes', async()=>{
    /** @type {{ paths: string[], changes: any[], settle: () => void }[]} */
    const saves = [];
    const { module, deps, write } = await volumeWith((session, changes)=>new Promise(resolve=>{
        saves.push({ paths: session.files.map((/** @type {any} */ file)=>file.path), changes,
            settle: ()=>resolve(undefined) });
    }));
    const { stopSaving } = await openSession(deps);
    await write('C:\\first.sav');
    // The burst settles and its save begins.
    await until(()=>saves.length === 1);
    await write('C:\\last.sav');
    const saved = stopSaving();
    await module.dispose();
    let ended = false;
    saved.then(()=>{ ended = true; });
    saves[0].settle();
    await until(()=>saves.length === 2);
    assert.deepEqual(saves[1].paths, ['C:\\first.sav', 'C:\\last.sav'],
        'the volume as the program left it, not as it is once gone');
    assert.deepEqual(saves[1].changes.map(change=>change.path), ['C:\\last.sav']);
    assert.equal(ended, false, 'and it is waited for');
    saves[1].settle();
    await saved;
});

test('a run\'s saves reach its store in the order they were taken, whichever process took them',
    async()=>{
        /** @type {Map<string, number>} */
        const store = new Map();
        /** @type {(() => void)[]} */
        const settles = [];
        const { module, deps, write } = await volumeWith(async session=>{
            const held = session.files.map((/** @type {any} */ file)=>[file.path, file.bytes[0]]);
            if (settles.length === 0)
            {
                await new Promise(resolve=>settles.push(()=>resolve(undefined)));
            }
            held.forEach((/** @type {[string, number]} */ [path, byte])=>store.set(path, byte));
        });
        const system = /** @type {any} */ ({});
        const first = await openSession({ ...deps, system });
        const second = await openSession({ ...deps, system, inherited: true, standing: true });
        await write('C:\\other.dat');
        await until(()=>settles.length === 1);
        await write('C:\\save.dat', 1);
        const left = first.stopSaving();
        await write('C:\\save.dat', 2);
        const ended = second.stopSaving();
        await new Promise(resolve=>setTimeout(resolve, 20));
        assert.equal(store.size, 0, 'the later ones wait for the first');
        settles[0]();
        await Promise.all([left, ended, system.session.saved]);
        assert.equal(store.get('C:\\save.dat'), 2, 'as the program left it');
        await module.dispose();
    });

test('a store that throws is said, and neither holds the end nor the saves after it', async()=>{
    let asked = 0;
    const { module, deps, said, write } = await volumeWith(()=>{
        asked++;
        throw new Error('refused');
    });
    const system = /** @type {any} */ ({});
    for (const inherited of [false, true])
    {
        const { stopSaving } = await openSession({ ...deps, system, inherited });
        await write('C:\\save.dat');
        await stopSaving();
    }
    assert.equal(asked, 2);
    assert.deepEqual(said.map(({ reason, error })=>[reason, error.message]),
        [['session-save', 'refused'], ['session-save', 'refused']]);
    await module.dispose();
});

test('a listener that throws at a failed save stops none of the saves after it', async t=>{
    /** @type {string[][]} */
    const asked = [];
    const { module, deps, write } = await volumeWith((session, changes)=>{
        asked.push(changes.map(change=>change.path));
        if (asked.length === 1)
        {
            throw new Error('refused');
        }
    });
    const events = createEvents();
    events.on('error', ()=>{
        throw new Error('the listener\'s own');
    });
    const shown = t.mock.method(console, 'error', ()=>{});
    const system = /** @type {any} */ ({});
    for (const [at, path] of ['C:\\a.sav', 'C:\\b.sav', 'C:\\c.sav'].entries())
    {
        const { stopSaving } = await openSession({ ...deps, events, system, inherited: at > 0 });
        await write(path);
        await stopSaving();
    }
    assert.deepEqual(asked, [['C:\\a.sav'], ['C:\\a.sav', 'C:\\b.sav'], ['C:\\c.sav']]);
    assert.match(String(shown.mock.calls[0]?.arguments[0]), /the listener's own/);
    await module.dispose();
});

test('a file a save could not read is said by its name and goes with the next, the rest stored',
    async()=>{
        /** @type {string[][]} */
        const asked = [];
        let offline = true;
        const { module, deps, said, write } = await volumeWith((session, changes)=>{
            asked.push(changes.map(change=>change.path).sort());
            if (offline)
            {
                throw new FilesUnread([{ path: 'C:\\big.pak', error: new Error('offline') }]);
            }
        });
        /** @type {string[]} */
        const losses = [];
        const events = { emit: (/** @type {string} */ name, /** @type {any} */ what)=>{
            if (name === 'loss')
            {
                losses.push(what.detail);
            }
        } };
        const system = /** @type {any} */ ({});
        const first = await openSession({ ...deps, events, system });
        await write('C:\\big.pak');
        await write('C:\\save.dat');
        await first.stopSaving();
        offline = false;
        // Nothing written since: the end of the next process tries it again.
        const second = await openSession({ ...deps, events, system, inherited: true });
        await second.stopSaving();
        assert.deepEqual(asked, [['C:\\big.pak', 'C:\\save.dat'], ['C:\\big.pak']]);
        assert.equal(losses.length, 1);
        assert.match(losses[0], /^C:\\big\.pak is not saved/);
        assert.deepEqual(said, []);
        await module.dispose();
    });

/** Numbers under `most`, the same for one seed. @param {number} seed */
function randomOf(seed){
    let state = Math.imul(seed, 0x9e3779b1) | 1;
    return (/** @type {number} */ most)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % most;
    };
}

// Processes come and go on one volume, their store slow or quick, and failing now and then.
// It keeps what each save names as changed, as the origin's does.
for (let seed = 1; seed <= 8; seed++)
{
    test(`however processes hand the saving over, the store ends as the volume: seed ${seed}`,
        async()=>{
            const random = randomOf(seed);
            /** @type {Map<string, number>} */
            const store = new Map();
            const seen = { saves: 0, failed: 0, busy: 0, clock: 0 };
            let reliable = false;
            const { module, filesystem, deps, said, write } = await volumeWith(
                (session, changes)=>{
                    seen.saves++;
                    assert.equal(seen.busy, 0, 'one save at a time');
                    const files = new Map(session.files.map((/** @type {any} */ file)=>
                        [file.path, file.bytes[0] + 256 * (file.bytes[1] ?? 0)]));
                    const clock = files.get('C:\\clock') ?? 0;
                    assert.ok(clock >= seen.clock, `the session of ${clock} after ${seen.clock}`);
                    seen.clock = clock;
                    const fails = !reliable && random(3) === 0;
                    seen.failed += fails ? 1 : 0;
                    if (fails && random(2) === 0)
                    {
                        throw new Error('refused at once');
                    }
                    seen.busy++;
                    return new Promise((resolve, reject)=>setTimeout(()=>{
                        seen.busy--;
                        if (fails)
                        {
                            reject(new Error('refused'));
                            return;
                        }
                        for (const { path } of changes.filter(change=>change.path))
                        {
                            if (files.has(path))
                            {
                                store.set(path, files.get(path));
                            }
                            else
                            {
                                store.delete(path);
                            }
                        }
                        resolve(undefined);
                    }, random(2) ? 0 : random(12)));
                });
            const system = /** @type {any} */ ({});
            const join = async()=>openSession({ ...deps, system,
                inherited: system.session !== undefined, standing: system.session !== undefined });
            const standing = [await join()];
            let clock = 0;
            const tick = ()=>{
                const handle = filesystem.open('C:\\clock',
                    { write: true, disposition: filesystem.Disposition.CREATE_ALWAYS });
                filesystem.write(handle, Uint8Array.of(++clock & 0xff, clock >>> 8));
                filesystem.close(handle);
            };
            for (let step = 0; step < 60; step++)
            {
                tick();
                const path = `C:\\${random(6)}.sav`;
                const kind = random(8);
                if (kind === 0 && filesystem.stat(path))
                {
                    filesystem.deleteFile(path);
                }
                else if (kind === 1 && standing.length < 4)
                {
                    standing.push(await join());
                }
                else if (kind === 2 && standing.length > 1)
                {
                    standing.splice(random(standing.length), 1)[0].stopSaving();
                }
                else
                {
                    await write(path, 1 + random(200));
                }
                if (random(10) === 0)
                {
                    // The burst settles, and a save begins.
                    await new Promise(resolve=>setTimeout(resolve, 255));
                }
            }
            reliable = true;
            tick();
            await write('C:\\end.sav', 7);
            /** @type {Map<string, number>} */
            const left = new Map(filesystem.export().map((/** @type {any} */ file)=>
                [file.path, file.bytes[0] + 256 * (file.bytes[1] ?? 0)]));
            await Promise.all(standing.map(one=>one.stopSaving()));
            await system.session.saved;
            assert.deepEqual([...store].sort(), [...left].sort());
            assert.equal(said.length, seen.failed, 'each that failed is said');
            assert.ok(seen.saves > 3, `${seen.saves} saves`);
            await module.dispose();
        });
}

test('the registry is made for a save that writes it, and not for a file\'s alone', async()=>{
    const root = fakeOpfs().root;
    const kept = opfsSession('game', async()=>root);
    const { module, deps, write } = await volumeWith(()=>{});
    let made = 0;
    /** @type {() => void} */
    let setValue = ()=>{};
    const { stopSaving } = await openSession({ ...deps,
        options: /** @type {any} */ ({ storage: { load: async()=>null, save: kept.save },
            bundle: { revision: 4 } }),
        registry: { toJSON: ()=>({ roots: [], made: ++made }),
            onChanged: (/** @type {() => void} */ told)=>{
                setValue = told;
                return ()=>{};
            } } });
    const saved = async()=>(await kept.load());
    await write('C:\\save.dat', 1);
    await until(()=>made === 1);
    await write('C:\\save.dat', 2);
    while ((await saved()).files[0]?.bytes[0] !== 2)
    {
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
    assert.equal(made, 1, 'the first save writes all of it, the second a file');
    setValue();
    await stopSaving();
    assert.deepEqual((await saved()).registry, { roots: [], made: 2, revision: 4,
        windows: 'winxp' });
    assert.equal(made, 2);
    await module.dispose();
});

test('a run saving to local storage keeps what a file it cannot fetch was saved as last', async()=>{
    // `openSession` calls a store's `save` bare: one that reached for itself by `this` threw,
    // and nothing of the session was stored.
    const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const items = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: (/** @type {string} */ key)=>items.get(key) ?? null,
        setItem: (/** @type {string} */ key, /** @type {string} */ text)=>items.set(key, text) } });
    const { module, deps, filesystem, said, write } = await volumeWith(()=>{});
    try
    {
        const kept = localStorageSession('bottlify:game');
        await kept.save({ files: [{ path: 'C:\\big.pak', bytes: Uint8Array.of(5) }],
            registry: null });
        const unread = { path: 'C:\\big.pak', size: 1, read: async()=>{
            throw new FilesUnread([{ path: 'C:\\big.pak', error: new Error('offline') }]);
        } };
        const { stopSaving } = await openSession({ ...deps,
            options: /** @type {any} */ ({ storage: 'local', id: 'game' }),
            filesystem: { ...filesystem, export: ()=>[unread, ...filesystem.export()] } });
        await write('C:\\save.dat', 7);
        await stopSaving();
        assert.deepEqual(said, [], 'no save failed');
        assert.deepEqual((await kept.load()).files.map(file=>[file.path, [...file.bytes]]),
            [['C:\\big.pak', [5]], ['C:\\save.dat', [7]]]);
    }
    finally
    {
        if (was)
        {
            Object.defineProperty(globalThis, 'localStorage', was);
        }
        else
        {
            delete (/** @type {any} */ (globalThis)).localStorage;
        }
        await module.dispose();
    }
});

test('the run loop is told of a save as long as it is being stored, one that fails too', async()=>{
    const arrivals = createArrivals();
    /** @type {(() => void)[]} */
    const ends = [];
    let fails = false;
    const { module, said, deps, write } = await volumeWith(()=>new Promise((resolve, reject)=>{
        ends.push(()=>(fails ? reject(new Error('full')) : resolve(undefined)));
    }));
    const { stopSaving } = await openSession({ ...deps,
        options: { ...deps.options, pacing: /** @type {any} */ ({ arrivals }) } });
    for (const failing of [false, true])
    {
        const before = ends.length;
        assert.equal(arrivals.inRow(), false);
        fails = failing;
        await write('C:\\save.dat', Number(failing));
        await until(()=>ends.length > before);
        assert.equal(arrivals.inRow(), true);
        ends[before]();
        await new Promise(resolve=>setTimeout(resolve, 5));
        assert.equal(arrivals.inRow(), false);
    }
    assert.equal(said.length, 1, 'the failure is said');
    const stopped = stopSaving();
    fails = false;
    await until(()=>ends.length === 3);
    ends[2]();
    await stopped;
    await module.dispose();
});
