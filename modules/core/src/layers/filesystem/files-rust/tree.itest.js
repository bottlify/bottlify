/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { fileAttributes, msToFileTime } from '../../win32/kernel32/filetime.js';
import { createOverlay } from '../internal/tree.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { createFilesystemModule } from '../module.js';
import { logHost } from '../../log/testing.fixture.js';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { rustModule } from '../../../system/rust-module.js';
import { createFileTree, openFileTree } from './files.js';
import { FILES_32, FILES_64 } from './files.bytes.js';

const GIB4 = 2 ** 32;
const ROOM = 1 << 19;
const FILL = 0xabababab;
const NOW = 1738234567123;
const EPOCH = Date.UTC(1980, 0, 1);

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / GIB4) >>> 0];

/** @param {Uint16Array} view @param {string} value */
function put(view, value){
    for (let i = 0; i < value.length; i++)
    {
        view[i] = value.charCodeAt(i);
    }
}

/** @param {boolean} wide @param {number} slots @param {boolean} [interrupt] */
async function setup(wide, slots, interrupt = true){
    const reserve = wide ? GIB4 : ROOM;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 8 });
    assert.equal(run.address, wide ? 'i64' : 'i32');
    const owner = createFileTree(run, slots);
    const tree = openFileTree(run, owner.place);
    const { numbers: k, call } = tree;
    const at = run.place(reserve, { name: 'test', reaching: true });
    const base = wide ? GIB4 - 4 : at;
    run.reach(at, base - at, base + ROOM - at);
    const buffer = bufferReaching(run.memory, base + ROOM);
    const a = new Uint16Array(buffer, base, 32768);
    const b = new Uint16Array(buffer, base + 65536, 32768);
    const out = new Uint32Array(buffer, base + 131072, 65536);
    const memory = new Uint8Array(buffer, owner.place.word * 4, owner.bytes);
    const local = new Uint8Array(buffer, tree.local * 4, tree.bytes);
    const clean = local.slice();
    let calls = 0;
    let retries = 0;
    let errors = 0;

    /** @param {number} op @param {string} [path] @param {string} [other]
     * @param {number} [arg] @param {number} [ms] @param {number} [size] */
    function ask(op, path = '', other = '', arg = 0, ms = 0, size = 0){
        const label = JSON.stringify([op, path, other, arg, ms, size]).slice(0, 160);
        const read = op === k.STAT || op === k.LIST || op === k.PATH_OF_ID;
        const cap = read ? out.length - 2 : 0;
        put(a, path);
        put(b, other);
        const left = path.length;
        const right = other.length;
        const before = memory.slice();
        const words = [op, arg, ...pair(ms), ...pair(size)];
        const dest = out.byteOffset + 4;
        /** @param {number} x @param {number} y @param {number} n @param {number} room */
        const send = (x, y, n, room)=>call(...words, ...pair(a.byteOffset), left, x,
            ...pair(b.byteOffset), right, y, ...pair(dest), n, room);
        /** @param {number} result @param {number} want */
        const refused = (result, want)=>{
            assert.equal(result, want, label);
            assert.deepEqual(memory, before, label);
            assert.equal(out[1], FILL, label);
            retries++;
        };
        calls++;
        out.fill(FILL, 0, read ? out.length : 2);
        if (interrupt && left)
        {
            refused(send(left - 1, right, cap, cap), k.NEED_A);
        }
        if (interrupt && right)
        {
            refused(send(left, right - 1, cap, cap), k.NEED_B);
        }
        if (interrupt && read)
        {
            refused(send(left, right, cap, cap - 1), k.NEED_OUT);
            const need = send(left, right, 0, 0);
            if (need > 0)
            {
                assert.ok(need <= cap);
                refused(send(left, right, need - 1, need - 1), need);
                assert.ok(out.subarray(0, need + 2).every(w=>w === FILL));
            }
        }
        const result = send(left, right, cap, cap);
        assert.equal(out[0], FILL);
        assert.equal(out[read && result > 0 ? result + 1 : 1], FILL);
        if (result < 0 || read)
        {
            assert.deepEqual(memory, before, label);
            errors += Number(result < 0);
        }
        if (calls % 97 === 1 || op === k.LIST)
        {
            assert.deepEqual(local, clean);
        }
        return result;
    }

    return { ask, k, tree, owner, run, memory, a, b, out, base, at,
        counts: ()=>({ calls, retries, errors }),
        close(){
            run.give(at);
            tree.dispose();
            owner.dispose();
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */
/** @typedef {NonNullable<ReturnType<ReturnType<typeof createOverlay>['stat']>>} Entry */

/** Compare every output byte, including the three FILETIMEs and record padding.
 * @param {Trial} trial @param {number} result @param {(Partial<Entry> & { path: string,
 * modified: number, id?: number })[]} entries */
function check(trial, result, entries){
    const { k, out } = trial;
    const words = entries.reduce((n, e)=>n + k.ENTRY_PATH + (e.path.length >> 1) + 1, 0);
    assert.equal(result, words);
    const expected = new Uint32Array(words);
    let at = 0;
    for (const e of entries)
    {
        const when = BigInt.asUintN(64, msToFileTime(e.modified));
        const times = new DataView(expected.buffer, 4 * at);
        for (const offset of [4, 12, 20])
        {
            times.setBigUint64(offset, when, true);
        }
        expected[at] = fileAttributes({ isDirectory: Boolean(e.directory),
            attributes: e.attributes ?? undefined, hidden: e.hidden, readOnly: e.readOnly });
        expected.set(pair(e.size ?? 0).reverse(), at + 7);
        expected[at + k.ENTRY_ID] = e.id ?? 0;
        expected[at + k.ENTRY_RAW] = e.attributes ?? 0;
        expected[at + k.ENTRY_SET] = Number(e.attributes != null);
        expected.set(pair(e.modified), at + k.ENTRY_MS);
        expected[at + k.ENTRY_LENGTH] = e.path.length;
        at += k.ENTRY_PATH;
        put(new Uint16Array(expected.buffer, at * 4), e.path);
        at += (e.path.length >> 1) + 1;
    }
    assert.deepEqual(out.subarray(1, words + 1), expected, entries[0]?.path);
}

/** @param {Trial} trial @param {number} seed */
function program(trial, seed){
    const { k, ask } = trial;
    const tree = createOverlay({ writable: createMemoryStore(), now: ()=>NOW });
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / GIB4 * n);
    };
    const roots = ['One', 'Two', 'three'];
    const names = ['ß', 'ss', 'sigma', 'Σ', 'σ', 'ς', 'ı', 'I', 'k', 'K', 'ÿ.txt', 'Ÿ.TXT',
        'Zeta', 'a', 'Ab', 'a_b', 'á.bin', '文', '😀.ini', '\udabc', 'dot.tar.gz', 'x y'];
    const masks = ['', '*', '*.*', '*.txt', 'a?', 'k.', 'a*', 'Ÿ.txt', '?.*', '*.*.gz'];
    const ops = [k.CREATE_FILE, k.CREATE_DIR, k.REMOVE_FILE, k.REMOVE_DIR, k.RENAME,
        k.SET_ATTR, k.SET_MODIFIED, k.CLEAR_ATTR, k.FILE_ID, k.STAT, k.LIST];
    const path = ()=>[roots[pick(roots.length)], names[pick(names.length)]];
    /** @param {Entry} e */
    const record = e=>({ ...e, id: tree.links().find(item=>item.owner === e.path)?.id ?? 0 });
    for (const root of roots)
    {
        assert.equal(ask(k.CREATE_DIR, root), Number(tree.createDirectory([root])));
    }
    for (let i = 0; i < 1400; i++)
    {
        const op = ops[pick(ops.length)];
        const from = path();
        const to = path();
        const name = from.join('\\');
        const attr = pick(65536) & ~1;
        const ms = NOW - pick(GIB4 * 3);
        const args = op === k.RENAME ? to.join('\\') : '';
        const value = op === k.SET_ATTR ? attr : 0;
        const time = op === k.CREATE_FILE ? NOW : op === k.SET_MODIFIED ? ms : 0;
        if (op === k.LIST)
        {
            const mask = masks[pick(masks.length)];
            check(trial, ask(op, from[0], mask), tree.list([from[0]], mask).map(record));
            continue;
        }
        const existing = tree.stat(from);
        if (op === k.RENAME && (existing?.directory
            || (existing && tree.stat(to)?.path === existing.path)))
        {
            continue;
        }
        let expected = 0;
        try
        {
            if (op === k.CREATE_FILE)
            {
                tree.createFile(from);
                expected = 1;
            }
            else if (op === k.CREATE_DIR)
            {
                expected = Number(tree.createDirectory(from));
            }
            else if (op === k.REMOVE_FILE)
            {
                tree.removeFile(from);
            }
            else if (op === k.REMOVE_DIR)
            {
                tree.removeDirectory(from);
            }
            else if (op === k.RENAME)
            {
                assert.ok(tree.moveFile(from, to));
            }
            else if (op === k.SET_ATTR || op === k.CLEAR_ATTR)
            {
                tree.setAttributes(from, op === k.CLEAR_ATTR ? null : attr & 0x31a7);
            }
            else if (op === k.SET_MODIFIED)
            {
                tree.setModified(from, ms);
            }
            else if (op === k.FILE_ID)
            {
                expected = tree.fileId(from);
            }
            else
            {
                tree.finalPath(from);
            }
        }
        catch (e){
            expected = k[/** @type {{ code: string }} */ (e).code];
            if (expected === undefined)
            {
                throw e;
            }
        }
        const answer = ask(op, name, args, value, time);
        if (op === k.STAT && existing)
        {
            check(trial, answer, [record(existing)]);
        }
        else
        {
            assert.equal(answer, expected, JSON.stringify([i, op, name, args]));
        }
        const actual = tree.stat(from);
        if (actual)
        {
            check(trial, ask(k.STAT, name), [record(actual)]);
        }
        else
        {
            assert.equal(ask(k.STAT, name), k.NOT_FOUND);
        }
    }
    for (const root of roots)
    {
        check(trial, ask(k.LIST, root.toUpperCase()), tree.list([root]).map(record));
    }
    assert.deepEqual(tree.verify(), []);
}
for (const wide of [false, true])
{
    const width = wide ? 64 : 32;
    for (const seed of [11, 481])
    {
        test(`shared tree against the overlay, seed ${seed}, wasm${width}`, async t=>{
            const trial = await setup(wide, 96);
            t.after(()=>trial.close());
            program(trial, seed);
            const direct = await setup(wide, 96, false);
            t.after(()=>direct.close());
            program(direct, seed);
            assert.deepEqual(trial.memory, direct.memory);
            assert.deepEqual(trial.out, direct.out);
            t.diagnostic(JSON.stringify(trial.counts()));
        });
    }
}
/** @param {Trial} trial */
async function subtree(trial){
    const { ask, k } = trial;
    const layer = createFilesystemModule();
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable: createMemoryStore() } } }, await logHost());
    const root = 'C:\\';
    try
    {
        const dirs = ['Data', 'Data\\Art', 'Data\\Art\\Small', 'Save'];
        for (const dir of dirs)
        {
            assert.equal(ask(k.CREATE_DIR, dir), Number(fs.createDirectory(root + dir)));
        }
        const file = 'Data\\Art\\Small\\Pic.bmp';
        fs.close(fs.open(root + file, { write: true, disposition: fs.Disposition.CREATE_NEW }));
        assert.equal(ask(k.CREATE_FILE, file, '', 0, NOW), 1);
        assert.equal(ask(k.FILE_ID), fs.fileId(root));
        const ids = [...dirs, file].reverse().map(path=>{
            const id = fs.fileId(root + path);
            assert.equal(ask(k.FILE_ID, path.toLowerCase()), id);
            fs.setModified(root + path, NOW + id);
            fs.setAttributes(root + path, 3);
            assert.equal(ask(k.SET_ATTR, path, '', 3), 0);
            assert.equal(ask(k.SET_MODIFIED, path, '', 0, NOW + id), 0);
            return id;
        });
        assert.throws(()=>fs.rename(root + 'Data', root + 'Data\\Art\\Sub'),
            { code: 'SHARING_VIOLATION' });
        assert.equal(ask(k.RENAME, 'data', 'dAta\\ART\\Sub'), k.SHARING_VIOLATION);
        assert.equal(ask(k.RENAME, 'data', 'SAVE'), k.ALREADY_EXISTS);
        assert.equal(ask(k.REMOVE_DIR, 'Data'), k.DIRECTORY_NOT_EMPTY);
        for (const [from, to] of [['data', 'Save\\Old'], ['Save\\Old', 'Save\\OLD'],
            ['save\\old\\art', 'Images'], ['images\\small\\pic.bmp', 'Images\\Icon.bmp']])
        {
            fs.rename(root + from, root + to);
            assert.equal(ask(k.RENAME, from, to), 0);
            for (const id of ids)
            {
                const path = fs.pathOfFileId(root, id);
                const e = { ...fs.stat(path), id, path: path.slice(3) };
                check(trial, ask(k.PATH_OF_ID, '', '', id), [e]);
                check(trial, ask(k.STAT, e.path.toLowerCase()), [e]);
            }
        }
        assert.equal(ask(k.REMOVE_FILE, 'Images\\Icon.bmp'), k.ACCESS_DENIED);
        assert.equal(ask(k.CLEAR_ATTR, 'Images\\Icon.bmp'), 0);
        assert.equal(ask(k.REMOVE_FILE, 'Images\\Icon.bmp'), 0);
        assert.equal(ask(k.PATH_OF_ID, '', '', ids[0]), k.NOT_FOUND);
        assert.equal(ask(k.REMOVE_DIR, 'Images\\Small'), 0);
    }
    finally
    {
        await layer.dispose();
    }
}

/** @param {Trial} trial */
function capacity(trial){
    const { ask, k } = trial;
    assert.equal(ask(k.REMOVE_DIR), k.ACCESS_DENIED);
    assert.equal(ask(k.RENAME, '', 'new'), k.ACCESS_DENIED);
    assert.equal(ask(k.CREATE_FILE), k.INVALID_PATH);
    assert.equal(ask(k.CREATE_FILE, 'missing\\child'), k.PATH_NOT_FOUND);
    assert.equal(ask(k.CREATE_DIR, 'Q'), 1);
    assert.equal(ask(k.CREATE_DIR, 'q'), 0);
    assert.equal(ask(k.CREATE_FILE, 'Q'), k.ALREADY_EXISTS);
    assert.equal(ask(k.CREATE_FILE, 'Q\\Ÿ.dat', '', 0x4011, -3), 1);
    assert.equal(ask(k.CREATE_FILE, 'q\\ÿ.DAT'), k.ALREADY_EXISTS);
    assert.equal(ask(k.CREATE_DIR, 'q\\ÿ.dat\\child'), k.NOT_A_DIRECTORY);
    assert.equal(ask(k.LIST, 'Q\\ÿ.dat'), k.NOT_A_DIRECTORY);
    const long = 'a'.repeat(255);
    assert.equal(ask(k.CREATE_FILE, long + 'b'), k.INVALID_PATH);
    assert.equal(ask(k.CREATE_FILE, long, '', 0, NOW), 1);
    assert.equal(ask(k.CREATE_DIR, 'more'), k.NO_ROOM);
    assert.equal(ask(k.FILE_ID, long), 64);
    assert.equal(ask(k.FILE_ID, 'q\\ÿ.dat'), 65);
    assert.equal(ask(k.REPLACE_FILE, long, 'q\\ÿ.dat'), k.ACCESS_DENIED);
    assert.equal(ask(k.REPLACE_FILE, long, 'q'), k.ACCESS_DENIED);
    check(trial, ask(k.PATH_OF_ID, '', '', 65), [
        { path: 'Q\\Ÿ.dat', id: 65, attributes: 33, modified: -3 }]);
    assert.equal(ask(k.SET_ATTR, 'q\\ÿ.dat', '', 0x80), 0);
    assert.equal(ask(k.REPLACE_FILE, long, 'q\\ÿ.dat'), 0);
    check(trial, ask(k.PATH_OF_ID, '', '', 64), [{ path: 'Q\\ÿ.dat', id: 64, modified: NOW }]);
    assert.equal(ask(k.PATH_OF_ID, '', '', 65), k.NOT_FOUND);
    for (let i = 0; i < 128; i++)
    {
        assert.equal(ask(k.CREATE_FILE, 'new'), 1);
        assert.equal(ask(k.FILE_ID, 'New'), 66 + i);
        assert.equal(ask(k.REMOVE_FILE, 'NEW'), 0);
        assert.equal(ask(k.PATH_OF_ID, '', '', 66 + i), k.NOT_FOUND);
        assert.equal(ask(k.FILE_ID, 'q\\ÿ.dat'), 64);
    }
}

/** @param {Trial} trial */
function index(trial){
    const { ask, k } = trial;
    const size = GIB4 * 13 + 19;
    assert.equal(ask(k.INDEX_DIR, 'Media', '', 1, EPOCH), 1);
    assert.equal(ask(k.INDEX_FILE, 'media\\É.bin', '', 1, NOW, size), 1);
    assert.equal(ask(k.SEAL), 0);
    assert.equal(ask(k.FILE_ID, 'media\\é.BIN'), 64);
    check(trial, ask(k.LIST, 'Media', '*.BIN'), [{ id: 64, modified: NOW, size, readOnly: true,
        path: 'Media\\É.bin', hidden: true }]);
    check(trial, ask(k.STAT, 'MEDIA'), [{ directory: true, modified: EPOCH,
        hidden: true, path: 'Media', readOnly: true }]);
    for (const op of [k.CREATE_DIR, k.INDEX_FILE, k.SET_MODIFIED, k.REMOVE_FILE, k.RENAME])
    {
        assert.equal(ask(op, 'media\\é.bin'), k.WRITE_PROTECTED);
    }
}
/** @param {Trial} trial */
async function race(trial){
    const { ask, k, owner, run } = trial;
    assert.equal(ask(k.CREATE_DIR, 'Shared'), 1);
    const count = 250;
    const workers = [0, 1, 2, 3].map(lane=>new Worker(
        new URL('./tree-worker.fixture.js', import.meta.url),
        { workerData: { lane, count, memory: run.memory, place: owner.place } }));
    /** @param {Worker} worker */
    const message = worker=>new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    const waiting = await Promise.all(workers.map(message));
    assert.deepEqual(waiting, workers.map(()=>'ready'));
    const answers = workers.map(message);
    for (const worker of workers)
    {
        worker.postMessage('go');
    }
    const results = await Promise.all(answers);
    assert.equal(results.reduce((sum, e)=>sum + e.won, 0), count);
    const ids = results[0].ids;
    assert.equal(new Set(ids).size, count);
    for (const result of results)
    {
        assert.deepEqual(result.ids, ids);
    }
    for (let i = 0; i < count; i++)
    {
        assert.equal(ask(k.FILE_ID, 'shared\\item' + i), ids[i]);
    }
    assert.equal(ask(k.RENAME, 'shared', 'moved'), 0);
    for (let i = 0; i < count; i++)
    {
        assert.equal(ask(k.FILE_ID, 'moved\\item' + i), ids[i]);
    }
    return results.map(({ busy, won })=>({ busy, won }));
}

for (const wide of [false, true])
{
    const width = wide ? 64 : 32;
    test(`case, identity and subtree moves against the filesystem, wasm${width}`, async t=>{
        const trial = await setup(wide, 24);
        t.after(()=>trial.close());
        await subtree(trial);
    });
    test(`capacity, collisions, replacement and slot reuse, wasm${width}`, async t=>{
        const trial = await setup(wide, 4);
        t.after(()=>trial.close());
        capacity(trial);
    });
    test(`indexed metadata and read-only media, wasm${width}`, async t=>{
        const trial = await setup(wide, 3);
        t.after(()=>trial.close());
        index(trial);
    });
    test(`four workers compete for each name and number, wasm${width}`,
        { timeout: 60000 }, async t=>{
            const trial = await setup(wide, 252);
            t.after(()=>trial.close());
            t.diagnostic(JSON.stringify(await race(trial)));
        });
}
/** @param {Trial} trial @param {boolean} wide */
function guards(trial, wide){
    const { ask, tree, k, run, owner, a, b, out, memory } = trial;
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (rustModule(run.memory, FILES_32, FILES_64)));
    const { word, slots } = owner.place;
    const bytes = owner.bytes;
    assert.equal(kernel.tree_bytes(slots), bytes);
    assert.throws(()=>createFileTree(run, 0), RangeError);
    assert.throws(()=>createFileTree(run, 0xffffffff), RangeError);
    assert.throws(()=>openFileTree(run, { word, slots: slots + 1 }), /invalid/);
    assert.throws(()=>openFileTree(run, { word: word + GIB4, slots }), /invalid/);
    assert.throws(()=>owner.dispose(), /still in use/);
    assert.equal(ask(k.CREATE_FILE, 'abc'), 1);
    const snapshot = memory.slice();
    assert.equal(kernel.tree_start(word, k.TREE_VERSION + 1, slots, k.CASE_PROBE), k.BAD_LAYOUT);
    assert.equal(kernel.tree_start(0xffffffff, k.TREE_VERSION, slots, k.CASE_PROBE),
        k.BAD_LAYOUT);
    assert.equal(kernel.tree_join(word, slots, word, k.CASE_PROBE), k.BAD_LAYOUT);
    const all = new Uint8Array(a.buffer, a.byteOffset, ROOM);
    const before = all.slice();
    const local = new Uint8Array(a.buffer, tree.local * 4, tree.bytes);
    const privateBefore = local.slice();
    const src = a.byteOffset;
    const dst = out.byteOffset;
    const args = [k.STAT, 0, 0, 0, 0, 0, ...pair(src), 3, 3,
        ...pair(b.byteOffset), 0, 0, ...pair(dst), 32, 32];
    /** @param {number} at @param {number[]} change @param {number} [want] */
    const reject = (at, change, want = k.BAD_RANGE)=>{
        const words = args.slice();
        words.splice(at, change.length, ...change);
        assert.equal(tree.call(...words), want);
        assert.deepEqual(memory, snapshot);
        assert.deepEqual(all, before);
        assert.deepEqual(local, privateBefore);
    };
    reject(0, [0xffff], k.UNSUPPORTED);
    reject(0, [k.SET_ATTR], k.INVALID_PARAMETER);
    for (let i = 0; i < args.length; i++)
    {
        reject(i, [args[i] + GIB4]);
    }
    reject(1, [NaN]);
    reject(2, [-1]);
    reject(6, [args[6] + 0.5]);
    reject(7, [Infinity]);
    assert.equal(tree.call(k.SEAL), k.BAD_RANGE);
    assert.deepEqual(memory, snapshot);
    reject(6, pair(src + 1));
    reject(6, [0xffffffff, 0xffffffff]);
    reject(6, [0, 0]);
    reject(6, pair(a.buffer.byteLength - 2));
    reject(9, [4]);
    reject(14, pair(dst + 2));
    reject(14, pair(src));
    reject(14, pair(a.buffer.byteLength - 4));
    reject(16, [0xffffffff, 0xffffffff]);
    reject(17, [33]);
    for (const address of [4 * word, 4 * tree.local, 4 * word + bytes - 4])
    {
        reject(6, pair(address));
        reject(14, pair(address));
    }
    if (wide)
    {
        assert.ok(src < GIB4 && src + 6 > GIB4);
        assert.ok(dst > GIB4);
        const high = b.byteOffset / 4;
        const upper = String.fromCharCode(k.CASE_PROBE).toUpperCase().charCodeAt(0);
        assert.equal(kernel.tree_start(high, k.TREE_VERSION, slots, upper), 0);
        const other = openFileTree(run, { word: high, slots });
        assert.equal(other.call(k.CREATE_FILE, 0, 0, 0, 0, 0, ...pair(src), 3, 3,
            0, 0, 0, 0, 0, 0, 0, 0), 1);
        other.dispose();
        assert.equal(kernel.tree_close(high, slots), 0);
    }
    const another = openFileTree(run, owner.place);
    assert.equal(another.call(...args), k.ENTRY_PATH + 2);
    another.dispose();
    const next = openFileTree(run, owner.place);
    assert.equal(another.call(...args), k.BAD_LAYOUT);
    assert.equal(next.call(...args), k.ENTRY_PATH + 2);
    assert.deepEqual(memory.subarray(-512), snapshot.subarray(-512));
    next.dispose();
}

/** @param {Trial} trial */
function reuseVolume({ run, owner, tree, k, a, memory }){
    const saved = tree.call;
    const second = openFileTree(run, owner.place);
    const name = 'Ÿ文😀.dat';
    put(a, name);
    const args = [k.CREATE_FILE, 0, 0, 0, 0, 0, ...pair(a.byteOffset), name.length,
        name.length, 0, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(saved(...args), 1);
    second.dispose();
    assert.throws(()=>owner.dispose(), /still in use/);
    assert.equal(saved(...args), k.ALREADY_EXISTS);
    tree.dispose();
    owner.dispose();

    const volume = createFileTree(run, 64);
    const current = openFileTree(run, volume.place);
    try
    {
        assert.deepEqual(volume.place, owner.place);
        assert.equal(current.local, tree.local);
        const fresh = memory.slice();
        const local = new Uint8Array(a.buffer, current.local * 4, current.bytes);
        const before = local.slice();
        assert.equal(saved(...args), k.BAD_LAYOUT);
        assert.equal(saved(NaN), k.BAD_LAYOUT);
        assert.equal(second.call(...args), k.BAD_LAYOUT);
        second.dispose();
        tree.dispose();
        owner.dispose();
        assert.deepEqual(memory, fresh);
        assert.deepEqual(local, before);
        assert.throws(()=>volume.dispose(), /still in use/);
        assert.equal(current.call(...args), 1);
        assert.equal(current.call(...args), k.ALREADY_EXISTS);
    }
    finally
    {
        current.dispose();
        current.dispose();
        volume.dispose();
        volume.dispose();
    }
}

/** @param {Trial} trial */
function longest(trial){
    const { ask, k } = trial;
    const part = 'z'.repeat(255);
    let at = '';
    for (let i = 0; i < 128; i++)
    {
        at += (i ? '\\' : '') + part;
        assert.equal(ask(k.CREATE_DIR, at), 1);
    }
    assert.equal(at.length, k.LIMIT);
    assert.equal(ask(k.FILE_ID, at), 64);
    assert.equal(ask(k.CREATE_DIR, 'd'), 1);
    assert.equal(ask(k.RENAME, part, 'd\\' + part), k.INVALID_PATH);
    check(trial, ask(k.PATH_OF_ID, '', '', 64), [
        { path: at, directory: true, id: 64, modified: EPOCH }]);
    assert.equal(ask(k.RENAME, part, 'd\\a'), 0);
    check(trial, ask(k.PATH_OF_ID, '', '', 64), [
        { path: 'd\\a' + at.slice(255), directory: true, id: 64, modified: EPOCH }]);
}

for (const wide of [false, true])
{
    const width = wide ? 64 : 32;
    test(`placement, address, alias and lifetime guards, wasm${width}`, async t=>{
        const trial = await setup(wide, 8);
        t.after(()=>trial.close());
        guards(trial, wide);
    });
    test(`saved calls stay retired after exact volume and attachment reuse, wasm${width}`,
        async t=>{
            const trial = await setup(wide, 64);
            t.after(()=>trial.close());
            reuseVolume(trial);
        });
    test(`a move must fit its deepest descendant, wasm${width}`, async t=>{
        const trial = await setup(wide, 130);
        t.after(()=>trial.close());
        longest(trial);
    });
}
