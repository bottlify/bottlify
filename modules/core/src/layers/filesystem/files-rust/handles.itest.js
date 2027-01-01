/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { guestOver, NO_HEAP } from '../../win32/common/guest.fixture.js';
import { everyRight } from '../../win32/kernel32/access.js';
import { CLOSE_HANDLE, createFileFunctions } from '../../win32/kernel32/files.js';
import { createNamedObjects } from '../../win32/kernel32/named-objects.js';
import { createThreadingFunctions } from '../../win32/kernel32/threading.js';
import { createVolume } from '../../win32/kernel32/vfs.js';
import { createFilesystemModule } from '../module.js';
import { createMemoryStore } from '../internal/memory-store.fixture.js';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { logHost } from '../../log/testing.fixture.js';
import { createFileTree, openFileTree } from './files.js';

const FOUR = 2 ** 32;
const NOW = 1738234567123;
const READ = 0x80000000;
const WRITE = 0x40000000;
const BOTH = 0xc0000000;
const DELETE = 0x10000;
const ROOT = 'C:\\';
const FILL = 0xabababab;
const A = 0x100;
const B = 0x400;
const OUT = 0x800;
const DATA = 0x1001;
const BODY = 0x2003;
const LENGTH = 1024;
const ROOM = 16384;

/** @param {number} n */
const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @param {Uint16Array} view @param {string} value */
function put(view, value){
    for (let i = 0; i < value.length; i++)
    {
        view[i] = value.charCodeAt(i);
    }
    view[value.length] = 0;
}

/** @param {boolean} wide @param {boolean} interrupt @param {number} [slots] */
async function setup(wide, interrupt, slots = 24){
    const reserve = wide ? FOUR : 1 << 19;
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 4 });
    assert.equal(run.address, wide ? 'i64' : 'i32');
    const owner = createFileTree(run, slots);
    const left = openFileTree(run, owner.place);
    const right = openFileTree(run, owner.place);
    const { numbers: k } = left;
    const at = run.place(reserve, { reaching: true, name: 'test' });
    const base = wide ? FOUR - A - 4 : at;
    run.reach(at, base - at, base + ROOM - at);
    run.reach(at, reserve - 65536, reserve);
    const buffer = bufferReaching(run.memory, at + reserve);
    const tree = new Uint8Array(buffer, owner.place.word * 4, owner.bytes);
    const bytes = new Uint8Array(buffer, base, ROOM);
    const a = new Uint16Array(buffer, base + A, 300);
    const b = new Uint16Array(buffer, base + B, 300);
    const out = new Uint32Array(buffer, base + OUT, 128);
    const stored = tree.slice();
    const memory = bytes.slice();
    let calls = 0;
    let misses = 0;

    /** @param {Uint8Array} expected @param {number} op @param {number} code
     * @param {number} offset */
    function failedCount(expected, op, code, offset){
        if ((op === k.READ_FILE || op === k.WRITE_FILE)
            && [k.INVALID_HANDLE, k.ACCESS_DENIED, k.WRITE_PROTECTED].includes(code))
        {
            expected.fill(0, offset, offset + 4);
        }
    }

    /** @param {number[]} words @param {number} code */
    function refuse(words, code){
        stored.set(tree);
        memory.set(bytes);
        failedCount(memory, words[0], code, words[14] + FOUR * words[15] - base);
        for (const attachment of [left, right])
        {
            assert.equal(attachment.call(...words), code, words.join(','));
            assert.deepEqual(tree, stored);
            assert.deepEqual(bytes, memory);
        }
        misses++;
    }

    /** @param {number} op @param {number} [id] @param {number[]} [first]
     * @param {number[]} [second] @param {string} [path] @param {string | number} [other]
     * @param {number} [count] @param {number} [body] */
    function ask(op, id = 0, first = [0, 0], second = [0, 0], path = '', other = '',
        count = 0, body = LENGTH)
    {
        const io = op === k.READ_FILE || op === k.WRITE_FILE;
        const two = [k.OPEN_FILE, k.FILE_SIZE, k.SEEK, k.POSITION].includes(op);
        const cap = io ? 1 : two ? 2 : op === k.STAT ? 120 : 0;
        put(a, path);
        if (typeof other === 'number')
        {
            b[0] = other;
            b[1] = other >>> 16;
        }
        else
        {
            put(b, other);
        }
        out.fill(FILL);
        const n = io ? count : path.length;
        const m = io ? body : typeof other === 'number' ? 2 : other.length;
        const words = [op, id, ...first, ...second, ...pair(base + (io ? DATA : A)), n, n,
            ...pair(base + (io ? BODY : B)), m, m, ...pair(out.byteOffset + 4), cap, cap];
        if (interrupt)
        {
            for (const [index, code] of [[9, k.NEED_A], [13, k.NEED_B], [17, k.NEED_OUT]])
            {
                if (words[index])
                {
                    words[index]--;
                    refuse(words, code);
                    words[index]++;
                }
            }
        }
        stored.set(tree);
        memory.set(bytes);
        const code = (calls++ % 2 ? right : left).call(...words);
        if (code < 0 || [k.GRANTED, k.FILE_SIZE, k.POSITION, k.IS_OPEN, k.STAT].includes(op))
        {
            assert.deepEqual(tree, stored);
        }
        if (code < 0 || op === k.IS_OPEN)
        {
            failedCount(memory, op, code, OUT + 4);
            assert.deepEqual(bytes, memory);
        }
        assert.equal(out[0], FILL);
        assert.equal(out[1 + cap], FILL);
        return code;
    }

    const last = at + reserve - 5;
    // cold: one fixture owns both attachments and the span reservation for the test.
    return { k, ask, refuse, left, right, base, owner, tree, bytes, out, last, run,
        counts: ()=>[calls, misses],
        close(complete = true){
            run.give(at);
            left.dispose();
            right.dispose();
            if (complete)
            {
                owner.dispose();
            }
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */
/** @typedef {{ js: number, rust: number }} Handle */

/** @param {Trial} trial @param {4 | 8} width */
async function reference(trial, width){
    const { k, ask, out, bytes } = trial;
    const layer = createFilesystemModule();
    const writable = createMemoryStore();
    const fs = await layer.create({ pageFile: await testPageFile(), now: ()=>NOW,
        drives: { C: { writable } } }, await logHost());
    const files = createVolume(fs, null);
    const handles = createHandleTable();
    const memory = new Uint8Array(ROOM);
    const guest = guestOver(memory, width);
    const result = new Uint32Array(memory.buffer, OUT, 2);
    let error = 0;
    const namedObjects = createNamedObjects();
    /** @param {number} code */
    const setLastError = code=>{
        error = code;
    };
    const fns = createFileFunctions({ guest, pointerSize: width, heap: NO_HEAP, handles,
        files: /** @type {Parameters<typeof createFileFunctions>[0]['files']} */ (files),
        setLastError, namedObjects, writeConsole: ()=>{} });
    const threading = createThreadingFunctions({ guest, pointerSize: width, kernel: { handles },
        namedObjects, setLastError, park: ()=>0, currentThread: ()=>null,
        handleType: handle=>handles.typeOf(handle), retainNode: node=>files.retain(node),
        close: handle=>fns[CLOSE_HANDLE](handle) });

    /** @param {string} path @param {number} [where] */
    function name(path, where = A){
        put(new Uint16Array(memory.buffer, where, 300), ROOT + path);
        return where;
    }
    /** @param {string} path */
    function directory(path){
        assert.ok(files.mkdir(ROOT + path));
        assert.equal(ask(k.CREATE_DIR, 0, undefined, undefined, path), 1);
    }
    /** @param {unknown} answer */
    function status(answer){
        assert.ok(answer === 1 || answer === 0);
        if (!answer)
        {
            assert.ok(error > 0);
            return -error;
        }
        return 0;
    }
    /** @param {string} path @param {boolean} [expectedOpen] */
    function check(path, expectedOpen){
        const entry = files.stat(ROOT + path);
        const held = files.isOpen(ROOT + path);
        assert.equal(ask(k.IS_OPEN, 0, undefined, undefined, path), Number(held));
        if (expectedOpen !== undefined)
        {
            assert.equal(held, expectedOpen);
        }
        const words = ask(k.STAT, 0, undefined, undefined, path);
        if (!entry)
        {
            assert.equal(words, k.NOT_FOUND);
            return;
        }
        assert.equal(words, k.ENTRY_PATH + 1 + (path.length >> 1));
        assert.deepEqual([...out.subarray(8, 10)], pair(entry.size).reverse());
        assert.equal(out[1 + k.ENTRY_RAW], entry.attributes ?? 0);
        assert.deepEqual([...out.subarray(1 + k.ENTRY_MS, 3 + k.ENTRY_MS)],
            pair(entry.modified));
    }
    /** @param {string} path @param {number} access @param {number} share
     * @param {number} disposition @param {number} [flags] */
    function open(path, access, share, disposition, flags = 0){
        error = -1;
        const js = fns.CreateFileW.handler([name(path), access, share, 0, disposition, flags, 0]);
        const rust = ask(k.OPEN_FILE, access, pair(NOW), [disposition, share], path, flags);
        const label = JSON.stringify([path, access, share, disposition, flags]);
        if (js === 0xffffffff)
        {
            assert.equal(rust, -error, label);
            return null;
        }
        assert.ok(rust > 0, label + ' got ' + rust);
        assert.equal(out[1], error, label);
        const rights = handles.access(js) ?? everyRight('file');
        assert.equal(out[2], rights, label);
        assert.equal(ask(k.GRANTED, rust), rights);
        return { js, rust };
    }
    /** @param {Handle} h @param {number} desired @param {number} options */
    function duplicate(h, desired, options){
        error = 0;
        result.fill(FILL);
        const answer = threading.DuplicateHandle.handler([0xffffffff, h.js, 0xffffffff, OUT,
            desired, 0, options]);
        const rust = ask(k.DUPLICATE, h.rust, undefined, [desired, options]);
        if (!answer)
        {
            assert.equal(rust, status(answer));
            assert.deepEqual([...result], [FILL, FILL]);
            return null;
        }
        assert.ok(rust > 0);
        const js = guest.ptr(OUT);
        assert.equal(rust === h.rust, js === h.js);
        assert.equal(result[1], width === 4 ? FILL : 0);
        assert.equal(ask(k.GRANTED, rust), handles.access(js) ?? everyRight('file'));
        return { js, rust };
    }
    /** @param {Handle} h */
    function close(h){
        error = 0;
        assert.equal(ask(k.CLOSE_FILE, h.rust), status(fns.CloseHandle.handler([h.js])));
    }
    /** @param {Handle} h @param {number} offset @param {number} origin */
    function seek(h, offset, origin){
        error = 0;
        result.fill(FILL);
        const answer = fns.SetFilePointerEx.handler([h.js, ...pair(offset), OUT, origin]);
        assert.equal(ask(k.SEEK, h.rust, pair(offset), [origin, 0]), status(answer));
        assert.deepEqual(out.subarray(1, 3), result);
    }
    /** @param {Handle} h @param {number} offset */
    function split(h, offset){
        const [low, high] = pair(offset);
        error = -1;
        guest.set32(OUT, high);
        const position = fns.SetFilePointer.handler([h.js, low, OUT, 0]);
        assert.equal(error, 0);
        assert.equal(ask(k.SEEK, h.rust, [low, high]), 0);
        assert.deepEqual([...out.subarray(1, 3)], [position, guest.u32(OUT)]);
        error = -1;
        const size = fns.GetFileSize.handler([h.js, OUT]);
        assert.equal(error, 0);
        assert.equal(ask(k.FILE_SIZE, h.rust), 0);
        assert.deepEqual([...out.subarray(1, 3)], [size, guest.u32(OUT)]);
    }
    /** @param {Handle} h */
    function end(h){
        error = 0;
        assert.equal(ask(k.SET_END, h.rust, pair(NOW)), status(fns.SetEndOfFile.handler([h.js])));
    }
    /** @param {Handle} h */
    function inspect(h){
        error = 0;
        result.fill(FILL);
        assert.equal(ask(k.FILE_SIZE, h.rust), status(fns.GetFileSizeEx.handler([h.js, OUT])));
        assert.deepEqual(out.subarray(1, 3), result);
        assert.equal(ask(k.POSITION, h.rust), 0);
        assert.deepEqual([...out.subarray(1, 3)], pair(handles.resolve(h.js).position));
        assert.equal(ask(k.GRANTED, h.rust), handles.access(h.js) ?? everyRight('file'));
    }
    /** @param {Handle} h @param {number} op @param {number[]} offset @param {number[]} size */
    function lock(h, op, offset, size){
        error = 0;
        const args = [h.js, ...offset, ...size];
        guest.set32(B + 2 * width, offset[0]);
        guest.set32(B + 2 * width + 4, offset[1]);
        const answer = op === k.LOCK_SHARED
            ? fns.LockFileEx.handler([h.js, 0, 0, ...size, B])
            : op === k.LOCK_RANGE ? fns.LockFile.handler(args) : fns.UnlockFile.handler(args);
        const code = ask(op, h.rust, offset, size);
        assert.equal(code, status(answer), [op, ...args].join(','));
        return code;
    }
    /** @param {string} path @param {string} [target] @param {boolean} [replace] */
    function move(path, target = '', replace = false){
        error = 0;
        const answer = target
            ? fns.MoveFileExW.handler([name(path), name(target, B), Number(replace)])
            : fns.DeleteFileW.handler([name(path)]);
        const op = !target ? k.REMOVE_FILE : replace ? k.REPLACE_FILE : k.RENAME;
        const code = ask(op, 0, undefined, undefined, path, target);
        assert.equal(code, status(answer));
        return code;
    }
    /** @param {Handle} h @param {string} path */
    function rename(h, path){
        error = 0;
        const offset = width * 2;
        memory.fill(0, B, B + 128);
        guest.set32(B + offset, path.length * 2);
        put(new Uint16Array(memory.buffer, B + offset + 4, 48), path);
        const size = offset + 4 + path.length * 2;
        const answer = fns.SetFileInformationByHandle.handler([h.js, 3, B, size]);
        assert.equal(ask(k.MOVE_HELD, h.rust, undefined, [0, 0], path), status(answer));
    }
    /** @param {Handle} h @param {number} flag */
    function pending(h, flag){
        error = 0;
        guest.set8(B, flag);
        const answer = fns.SetFileInformationByHandle.handler([h.js, 4, B, 1]);
        assert.equal(ask(k.DELETE_PENDING, h.rust, undefined, [flag, 0]), status(answer));
    }
    /** @param {Handle} h @param {boolean} write @param {number} count @param {number} seed */
    function io(h, write, count, seed){
        const number = ask(k.HANDLE_ID, h.rust);
        assert.ok(number > 0);
        const buffer = memory.subarray(DATA - 1, DATA + 128);
        buffer.fill(0xcd);
        if (write)
        {
            for (let i = 0; i < count; i++)
            {
                buffer[1 + i] = (seed + i * 19) & 255;
            }
        }
        bytes.set(buffer, DATA - 1);
        error = 0;
        result.fill(FILL);
        const answer = (write ? fns.WriteFile : fns.ReadFile)
            .handler([h.js, DATA, count, OUT, 0]);
        const op = write ? k.WRITE_FILE : k.READ_FILE;
        const code = ask(op, h.rust, write ? pair(NOW) : undefined, [number, 0], '', '', count);
        assert.equal(code, status(answer));
        assert.equal(out[1], result[0]);
        assert.deepEqual(bytes.subarray(DATA - 1, DATA + 128), buffer);
        if (write && code === 0)
        {
            const file = handles.resolve(h.js, 'file');
            assert.deepEqual(bytes.subarray(BODY, BODY + file.position),
                writable.read(file.node.path, 0, file.position));
        }
        inspect(h);
    }
    // cold: a single host and handler table drive the entire reference program.
    return { directory, open, close, duplicate, seek, split, end, inspect, lock, move, rename,
        pending, io, check, dispose: ()=>layer.dispose() };
}

/** @typedef {Awaited<ReturnType<typeof reference>>} Reference */

/** @param {Trial} trial @param {Reference} api */
function examples({ ask, k, bytes, out }, api){
    const { open, close, duplicate, seek, inspect, end, lock, io, check, move, pending } = api;
    const path = 'record.bin';
    api.directory('folder');
    assert.equal(open('folder', READ, 7, 3), null);
    const dir = open('folder', READ, 1, 3, 0x02000000);
    assert.ok(dir);
    assert.equal(open('folder', WRITE, 7, 3, 0x02000000), null);
    move('folder', 'new-folder');
    close(dir);
    const child = open('folder\\data', BOTH, 7, 1);
    assert.ok(child);
    move('folder', 'new-folder');
    check('new-folder\\data');
    inspect(child);
    close(child);
    assert.equal(open('missing\\child', BOTH, 7, 4), null);
    assert.equal(open(path, READ, 7, 3), null);
    assert.equal(open(path, WRITE, 7, 5), null);
    assert.equal(open(path, WRITE, 7, 0), null);
    const one = open(path, BOTH, 3, 1, 2);
    assert.ok(one);
    check(path);
    const other = open('RECORD.bin', READ, 7, 4);
    assert.ok(other);
    const query = open(path, 0, 0, 3);
    assert.ok(query);
    assert.equal(open(path, 0, 0, 1), null);
    assert.equal(open(path, READ, 1, 3), null);
    assert.equal(open(path, 2, 7, 5), null);
    assert.equal(open(path, DELETE, 7, 3), null);
    const alias = duplicate(one, READ, 0);
    assert.ok(alias);
    assert.equal(duplicate(alias, WRITE, 0), null);
    assert.equal(duplicate(alias, 0x01000000, 0), null);
    assert.equal(duplicate(one, 0x04000000, 0), null);
    assert.equal(duplicate(alias, 0x02000000, 0), null);
    api.split(one, FOUR - 1);
    end(one);
    api.split(alias, FOUR - 1);
    inspect(alias);
    seek(alias, 6, 1);
    end(alias);
    end(one);
    api.split(alias, FOUR + 5);
    inspect(other);
    inspect(query);
    seek(other, -7, 2);
    seek(other, -FOUR, 1);
    seek(other, 0, 3);
    move(path);
    move(path, 'other');
    check(path);
    assert.equal(open(path, WRITE, 0, 2), null);
    check(path);
    inspect(other);

    const span = pair(FOUR + 1);
    const here = pair(FOUR - 1);
    lock(one, k.LOCK_RANGE, here, span);
    lock(one, k.LOCK_SHARED, here, span);
    lock(alias, k.LOCK_SHARED, here, span);
    lock(alias, k.UNLOCK_RANGE, here, span);
    lock(one, k.UNLOCK_RANGE, here, span);
    lock(alias, k.LOCK_SHARED, here, span);
    lock(other, k.LOCK_RANGE, here, span);
    lock(alias, k.UNLOCK_RANGE, here, span);
    lock(one, k.UNLOCK_RANGE, here, span);
    // The stored point is included at the start and excluded at the end.
    assert.equal(lock(one, k.LOCK_SHARED, here, pair(0)), 0);
    assert.equal(lock(other, k.LOCK_RANGE, here, pair(1)), k.LOCK_VIOLATION);
    assert.equal(lock(other, k.LOCK_RANGE, pair(FOUR - 2), pair(2)), k.LOCK_VIOLATION);
    assert.equal(lock(other, k.LOCK_RANGE, pair(FOUR - 2), pair(1)), 0);
    assert.equal(lock(other, k.LOCK_RANGE, pair(FOUR), pair(1)), 0);
    const half = [0, 0x80000000];
    assert.equal(lock(one, k.LOCK_RANGE, half, half), 0);
    assert.equal(lock(other, k.LOCK_SHARED, pair(-1), pair(1)), k.LOCK_VIOLATION);
    assert.equal(lock(one, k.UNLOCK_RANGE, half, half), 0);
    assert.equal(lock(one, k.LOCK_RANGE, pair(-1), pair(2)), k.INVALID_PARAMETER);
    assert.equal(lock(one, k.LOCK_RANGE, pair(-1), pair(1)), 0);
    assert.equal(lock(one, k.LOCK_RANGE, pair(-1), pair(0)), 0);
    assert.equal(lock(alias, k.LOCK_RANGE, pair(-2), pair(1)), 0);
    close(one);
    assert.equal(lock(alias, k.LOCK_RANGE, pair(-1), pair(1)), 0);
    inspect(alias);
    move(path);
    close(other);
    close(query);
    close(alias);
    close(alias);
    assert.equal(duplicate(alias, 0, 2), null);
    seek(alias, 0, 0);
    const truncate = open(path, WRITE, 7, 5);
    assert.ok(truncate);
    inspect(truncate);
    check(path);
    close(truncate);
    const fresh = open(path, BOTH, 7, 2);
    assert.ok(fresh);
    assert.notEqual(fresh.rust, one.rust);
    check(path);
    close(one);
    lock(one, k.LOCK_RANGE, here, span);
    inspect(fresh);
    const execute = open(path, 0x20000000, 7, 3);
    assert.ok(execute);
    io(execute, false, 1, 0);
    close(execute);
    const append = duplicate(fresh, 4, 0);
    assert.ok(append);
    bytes.fill(0x71, BODY - 1, BODY + LENGTH + 1);
    io(fresh, false, 0, 0);
    io(fresh, true, 28, 19);
    seek(fresh, 3, 0);
    io(append, true, 4, 86);
    io(append, false, 1, 0);
    seek(fresh, 0, 0);
    io(fresh, false, 64, 0);
    seek(fresh, 9, 0);
    end(fresh);
    seek(fresh, 23, 0);
    end(fresh);
    seek(fresh, 5, 0);
    io(fresh, false, 40, 0);
    seek(fresh, 31, 0);
    io(fresh, true, 3, 69);
    seek(fresh, 0, 0);
    io(fresh, false, 40, 0);
    assert.equal(bytes[BODY - 1], 0x71);
    assert.equal(bytes[BODY + LENGTH], 0x71);
    assert.deepEqual(bytes.subarray(DATA, DATA + 34), bytes.subarray(BODY, BODY + 34));
    const number = ask(k.HANDLE_ID, fresh.rust);
    assert.equal(ask(k.WRITE_FILE, fresh.rust, pair(NOW), [number, 0], '', '', 1, 34),
        k.NO_ROOM);
    assert.equal(ask(k.WRITE_FILE, fresh.rust, pair(NOW), [number + 1, 0], '', '', 1),
        k.BAD_LAYOUT);
    assert.equal(duplicate(append, 0, 1)?.rust, append.rust);
    io(append, true, 3, 123);
    close(append);
    api.rename(fresh, 'refused');
    pending(fresh, 1);
    const destination = open('other', 0, 0, 1);
    assert.ok(destination);
    move(path, 'other', true);
    close(destination);
    move(path, 'other', true);
    inspect(fresh);
    assert.equal(ask(k.HANDLE_ID, fresh.rust), number);
    check('other');
    move('other');
    inspect(fresh);
    check('other');
    const again = open('other', BOTH, 7, 1);
    assert.ok(again);
    assert.notEqual(ask(k.HANDLE_ID, again.rust), number);
    seek(again, 77, 0);
    end(again);
    inspect(fresh);
    close(again);
    close(fresh);

    const removed = open('Gone.bin', READ, 4, 1);
    assert.ok(removed);
    const held = duplicate(removed, 0, 2);
    assert.ok(held);
    assert.equal(move('gone.bin'), 0);
    check('GONE.bin', true);
    close(removed);
    check('gone.bin', true);
    close(held);
    check('GONE.bin', false);

    const locked = open('origin', READ, 7, 1);
    assert.ok(locked);
    lock(locked, k.LOCK_RANGE, here, span);
    move('origin', 'next');
    lock(locked, k.UNLOCK_RANGE, here, span);
    move('next', 'origin');
    lock(locked, k.UNLOCK_RANGE, here, span);
    close(locked);

    const holder = open(path, BOTH + DELETE, 0, 4);
    assert.ok(holder);
    move(path, 'renamed');
    api.rename(holder, 'renamed');
    check('renamed');
    pending(holder, 1);
    assert.equal(ask(k.MOVE_HELD, holder.rust, undefined, undefined, 'later'), k.UNSUPPORTED);
    assert.equal(open('renamed', 0, 7, 3), null);
    pending(holder, 0);
    const viewer = open('renamed', 0, 0, 3);
    assert.ok(viewer);
    pending(holder, 1);
    close(holder);
    check('renamed');
    close(viewer);
    check('renamed');
    const remove = open(path, READ, 7, 2, 0x04000000);
    assert.ok(remove);
    const same = duplicate(remove, 0, 2);
    assert.ok(same);
    const last = open(path, READ, 7, 3);
    assert.ok(last);
    close(remove);
    const interim = open(path, READ, 7, 3);
    assert.ok(interim);
    close(interim);
    close(same);
    assert.equal(open(path, 0, 0, 3), null);
    close(last);
    check(path);
    const ro = open(path, 0, 7, 1, 1);
    assert.ok(ro);
    close(ro);
    assert.equal(open(path, WRITE, 7, 3), null);
    assert.equal(open(path, 0, 7, 2), null);
    const max = open(path, 0x02000000, 7, 3);
    assert.ok(max);
    close(max);
    move(path);
    check(path);
    assert.equal(out[1 + k.ENTRY_RAW], 33);
}

/** @param {Trial} trial @param {Reference} api @param {number} seed */
function program({ k }, api, seed){
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR * n);
    };
    const path = 'Journal';
    const masks = [0, 1, 2, 4, READ, WRITE, BOTH, DELETE, 0x20000000, 0x10000000,
        0x02000000, 0x80, 0x20, 0x1f01ff];
    /** @type {Handle[]} */
    const live = [];
    let opened = 0;
    for (let i = 0; i < 360; i++)
    {
        const h = live[pick(live.length)];
        const op = pick(13);
        if (!h || (op <= 2 && live.length < 10))
        {
            const made = api.open(pick(2) ? path : 'JOURNAL', masks[pick(masks.length)],
                pick(2) ? 7 : pick(8), 1 + pick(5), pick(2) ? 2 : 0);
            if (made)
            {
                live.push(made);
                opened++;
            }
        }
        else if (op === 3 && live.length < 10)
        {
            const copy = api.duplicate(h, masks[pick(masks.length)], pick(4));
            if (copy && copy.rust !== h.rust)
            {
                live.push(copy);
            }
        }
        else if (op === 4 || op === 5 || live.length === 10)
        {
            api.close(h);
            live.splice(live.indexOf(h), 1);
        }
        else if (op === 6)
        {
            api.end(h);
        }
        else if (op === 7 || op === 8)
        {
            api.seek(h, pick(200), 0);
            api.io(h, op === 8, 1 + pick(43), pick(256));
        }
        else if (op === 9 || op === 10)
        {
            const kind = [k.LOCK_RANGE, k.LOCK_SHARED, k.UNLOCK_RANGE][pick(3)];
            api.lock(h, kind, pair(FOUR + pick(4)), pair(pick(3)));
        }
        else
        {
            api.seek(h, pick(40) - 25, pick(3));
        }
        for (const entry of live)
        {
            api.inspect(entry);
        }
        api.check(path);
    }
    assert.ok(opened > 10);
    for (const h of live)
    {
        api.close(h);
    }
    api.check(path);
}

/** @param {Trial} trial */
function keyLimits({ k, ask }){
    const parent = 'p'.repeat(255);
    assert.equal(ask(k.CREATE_DIR, 0, undefined, undefined, parent), 1);
    const key = parent + '\\abcd';
    const id = ask(k.OPEN_FILE, READ, pair(NOW), [1, 4], key);
    assert.ok(id > 0);
    assert.equal(ask(k.LOCK_RANGE, id, pair(1), pair(1)), 0);
    assert.equal(ask(k.REMOVE_FILE, 0, undefined, undefined, key), 0);
    assert.equal(ask(k.IS_OPEN, 0, undefined, undefined, key.toUpperCase()), 1);
    assert.equal(ask(k.OPEN_FILE, WRITE, pair(NOW), [1, 7], key), k.SHARING_VIOLATION);
    assert.equal(ask(k.UNLOCK_RANGE, id, pair(1), pair(1)), 0);
    assert.equal(ask(k.CLOSE_FILE, id), 0);
    assert.equal(ask(k.IS_OPEN, 0, undefined, undefined, key), 0);

    const longer = key + 'e';
    const next = ask(k.OPEN_FILE, READ, pair(NOW), [1, 4], longer);
    assert.ok(next > 0);
    assert.equal(ask(k.OPEN_FILE, WRITE, pair(NOW), [3, 7], longer), k.SHARING_VIOLATION);
    assert.equal(ask(k.LOCK_RANGE, next, pair(1), pair(1)), k.UNSUPPORTED);
    assert.equal(ask(k.REMOVE_FILE, 0, undefined, undefined, longer), k.UNSUPPORTED);
    assert.equal(ask(k.IS_OPEN, 0, undefined, undefined, longer), 1);
    assert.equal(ask(k.CLOSE_FILE, next), 0);
    assert.equal(ask(k.REMOVE_FILE, 0, undefined, undefined, longer), 0);
}

/** @param {Trial} trial */
function guards({ k, ask, refuse, owner, left, right, base, bytes, out, tree, last, run }){
    const id = ask(k.OPEN_FILE, BOTH, pair(NOW), [1, 7], 'first');
    assert.ok(id > 0);
    const number = ask(k.HANDLE_ID, id);
    assert.ok(number > 0);
    const state = new Uint32Array(tree.buffer, tree.byteOffset, 1);
    const version = state[0];
    assert.equal(version, k.TREE_VERSION);
    state[0] = 0;
    assert.equal(ask(k.CLOSE_FILE, id), k.BAD_LAYOUT);
    state[0] = version;
    assert.ok(ask(k.GRANTED, id) > 0);
    assert.equal(ask(k.SEEK, id, pair(-1)), k.NEGATIVE_SEEK);
    assert.equal(ask(k.SEEK, id, [0xffffffff, 0x7fffffff]), 0);
    assert.deepEqual([...out.subarray(1, 3)], [0xffffffff, 0x7fffffff]);
    assert.equal(ask(k.SEEK, id, [0xffffffff, 0x7fffffff], [1, 0]), 0);
    assert.deepEqual([...out.subarray(1, 3)], [0xfffffffe, 0xffffffff]);
    assert.equal(ask(k.SEEK, id, [2, 0], [1, 0]), k.UNSUPPORTED);
    assert.equal(ask(k.SEEK, id, [0, 0x80000000], [1, 0]), 0);
    assert.deepEqual([...out.subarray(1, 3)], [0xfffffffe, 0x7fffffff]);
    assert.equal(ask(k.SEEK, id), 0);
    const args = [k.WRITE_FILE, id, ...pair(NOW), number, 0, ...pair(base + DATA), 5, 5,
        ...pair(base + BODY), LENGTH, LENGTH, ...pair(base + OUT), 1, 1];
    /** @param {number} index @param {number[]} change @param {number} [code] */
    function invalid(index, change, code = k.BAD_RANGE){
        const copy = args.slice();
        copy.splice(index, change.length, ...change);
        refuse(copy, code);
    }
    for (const bad of [0, 0xffffffff, 0x7fffffff, id + 4096])
    {
        invalid(1, [bad], k.INVALID_HANDLE);
        for (const op of [k.CLOSE_FILE, k.DUPLICATE, k.SET_END, k.SEEK, k.FILE_SIZE,
            k.POSITION, k.GRANTED, k.HANDLE_ID, k.LOCK_RANGE, k.LOCK_SHARED, k.UNLOCK_RANGE,
            k.DELETE_PENDING, k.MOVE_HELD])
        {
            assert.equal(ask(op, bad), k.INVALID_HANDLE);
        }
    }
    invalid(4, [0], k.BAD_LAYOUT);
    invalid(4, [number + 1], k.BAD_LAYOUT);
    invalid(5, [1], k.INVALID_PARAMETER);
    for (const index of [6, 10, 14])
    {
        invalid(index, [0, 0]);
        invalid(index, [0xffffffff, 0xffffffff]);
        invalid(index, pair(bytes.buffer.byteLength - 1));
        invalid(index, pair(tree.byteOffset));
        invalid(index, pair(left.local * 4));
        invalid(index, pair(right.local * 4));
        invalid(index, pair(tree.byteOffset + tree.byteLength - 1));
        invalid(index + 3, [0xffffffff]);
    }
    invalid(6, pair(base + BODY - 4));
    invalid(10, pair(base + DATA + 4));
    invalid(14, pair(base + DATA - 1));
    invalid(14, pair(base + BODY + 1));
    invalid(14, pair(base + OUT + 1));
    invalid(16, [0, 0]);
    invalid(8, [0xffffffff, 0]);
    invalid(12, [0xffffffff, 0]);
    for (const attachment of [left, right])
    {
        const before = tree.slice();
        const local = new Uint8Array(bytes.buffer, attachment.local * 4, attachment.bytes);
        const initial = local.slice();
        for (const index of [6, 10, 14])
        {
            const words = args.slice();
            words.splice(index, 2, ...pair(local.byteOffset));
            assert.equal(attachment.call(...words), k.BAD_RANGE);
            assert.deepEqual(local, initial);
            assert.deepEqual(tree, before);
        }
    }
    const tail = new Uint8Array(bytes.buffer, last, 5);
    tail.set([0, 1, 2, 3, 4]);
    const edge = args.slice();
    edge.splice(6, 2, ...pair(last));
    assert.equal(right.call(...edge), 0);
    assert.deepEqual([...bytes.subarray(BODY, BODY + 5)], [...tail]);
    assert.equal(ask(k.SEEK, id), 0);
    assert.equal(ask(k.READ_FILE, id, undefined, [number, 0], '', '', 5, 4), k.NO_ROOM);
    assert.equal(ask(k.READ_FILE, id, undefined, [number, 0], '', '', 5, 5), 0);
    assert.deepEqual([...bytes.subarray(DATA, DATA + 5)], [...tail]);
    assert.equal(ask(k.OPEN_FILE, WRITE, pair(NOW), [1, 7], 'second'), k.NO_ROOM);
    assert.equal(ask(k.IS_OPEN, 0, undefined, undefined, 'second'), 0);
    assert.equal(ask(k.OPEN_FILE, READ, pair(NOW), [3, 7], 'first', 0x40000000),
        k.UNSUPPORTED);
    const short = [k.OPEN_FILE, WRITE, ...pair(NOW), 2, 7, ...pair(base + A), 5, 5,
        ...pair(base + B), 2, 2, ...pair(base + OUT), 1, 1];
    refuse(short, k.BAD_RANGE);
    short.splice(16, 2, 2, 2);
    short.splice(14, 2, ...pair(base + B));
    refuse(short, k.BAD_RANGE);
    short.splice(14, 2, ...pair(base + A));
    refuse(short, k.BAD_RANGE);

    const opened = [id];
    for (let i = 1; i < owner.handles; i++)
    {
        const next = ask(k.DUPLICATE, id, undefined, [0, 2]);
        assert.ok(next > 0);
        opened.push(next);
    }
    assert.equal(new Set(opened).size, owner.handles);
    assert.equal(ask(k.OPEN_FILE, WRITE, pair(NOW), [2, 7], 'first'), k.NO_ROOM);
    assert.equal(ask(k.DUPLICATE, id), k.NO_ROOM);
    assert.equal(ask(k.FILE_SIZE, id), 0);
    assert.equal(out[1], 5);
    for (let i = 0; i < owner.handles; i++)
    {
        assert.equal(ask(k.LOCK_RANGE, id, pair(i), pair(1)), 0);
    }
    assert.equal(ask(k.LOCK_RANGE, id, pair(FOUR), pair(2)), k.NO_ROOM);
    assert.equal(ask(k.UNLOCK_RANGE, id, pair(0), pair(1)), 0);
    assert.equal(ask(k.LOCK_RANGE, id, pair(FOUR), pair(2)), 0);
    assert.equal(ask(k.CLOSE_FILE, id), 0);
    const reused = ask(k.OPEN_FILE, READ, pair(NOW), [3, 7], 'first');
    assert.ok(reused > 0 && reused !== id);
    invalid(1, [id], k.INVALID_HANDLE);
    assert.equal(ask(k.CLOSE_FILE, id), k.INVALID_HANDLE);
    assert.equal(ask(k.LOCK_RANGE, reused, pair(FOUR), pair(2)), 0);
    for (const token of opened.slice(1))
    {
        assert.equal(ask(k.CLOSE_FILE, token), 0);
    }
    assert.equal(ask(k.CLOSE_FILE, reused), 0);
    assert.equal(ask(k.SEAL), 0);
    assert.equal(ask(k.OPEN_FILE, WRITE, pair(NOW), [3, 7], 'absent'), k.WRITE_PROTECTED);
    const read = ask(k.OPEN_FILE, READ, pair(NOW), [3, 7], 'first');
    assert.ok(read > 0);
    left.dispose();
    right.dispose();
    const snapshot = tree.slice();
    assert.throws(()=>owner.dispose(), /still in use/);
    assert.deepEqual(tree, snapshot);
    const next = openFileTree(run, owner.place);
    const close = [k.CLOSE_FILE, read, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(left.call(...close), k.BAD_LAYOUT);
    assert.equal(right.call(...close), k.BAD_LAYOUT);
    assert.equal(next.call(...close), 0);
    next.dispose();
}

for (const wide of [false, true])
{
    const width = wide ? 8 : 4;
    test('file dispositions, alias lifetime, range locks and data, wasm' + width * 8, async t=>{
        const trial = await setup(wide, true);
        t.after(()=>trial.close());
        const api = await reference(trial, width);
        t.after(()=>api.dispose());
        examples(trial, api);
        assert.ok(trial.counts()[1] > 100);
    });
    test('sharing, locks and detached names at 260 and 261 units, wasm' + width * 8, async t=>{
        const trial = await setup(wide, true, 3);
        t.after(()=>trial.close());
        keyLimits(trial);
    });
    test('handle rollback, span guards and exhaustion, wasm' + width * 8, async t=>{
        const trial = await setup(wide, true, 2);
        t.after(()=>trial.close());
        guards(trial);
    });
    for (const seed of [72, 9981])
    {
        test('open files against kernel32, seed ' + seed + ', wasm' + width * 8, async t=>{
            /** @param {boolean} interrupt */
            async function run(interrupt){
                const trial = await setup(wide, interrupt);
                const api = await reference(trial, width);
                let complete = false;
                try
                {
                    program(trial, api, seed);
                    const [calls, misses] = trial.counts();
                    assert.ok(calls > 1000 && (interrupt ? misses > 500 : misses === 0));
                    t.diagnostic(JSON.stringify({ calls, misses }));
                    complete = true;
                    return [trial.tree.slice(), trial.bytes.slice()];
                }
                finally
                {
                    await api.dispose();
                    trial.close(complete);
                }
            }
            const interrupted = await run(true);
            assert.deepEqual(await run(false), interrupted);
        });
    }
}
