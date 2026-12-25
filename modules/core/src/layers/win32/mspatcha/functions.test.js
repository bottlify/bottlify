/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * mspatcha's entry points over a volume, handles and memory of the test's
 * own, with the outcomes Wine's conformance tests record for Windows: the
 * last error a call leaves, the files it leaves behind, where it leaves a
 * handle, and what it writes into the program's memory.
 */

import { NoRoom } from '@bottlify/cellar';
import { lzxdStream, writer } from '../cabinet/lzx.fixture.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, readIntoPieces } from '../common/guest.fixture.js';
import { createMspatchaFunctions } from './functions.js';
import { APPLY_OPTION, PATCH_ERROR, PATCH_OPTION } from './pa19.js';
import { ascii, buildPatch, storedStream, tinyPe32 } from './pa19.fixture.js';
import { decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { argBytesOf } from '../../../system/signature.js';
import { liesIn } from '../../../system/buffer-now.js';

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_CANCELLED = 1223;
const INVALID_HANDLE_VALUE = 0xffffffff;

const PLAIN = PATCH_OPTION.USE_LZX_A | PATCH_OPTION.NO_REBASE | PATCH_OPTION.NO_RESTIMEFIX
    | PATCH_OPTION.NO_TIMESTAMP;
const TIME = 1555736005;

const OLD = ascii('the old contents of the file');
const NEW = ascii('the new contents, a little longer');
const PATCH = buildPatch({ flags: PLAIN, timestamp: TIME, newBytes: NEW,
    oldFiles: [{ bytes: OLD, stream: storedStream(NEW) }] });

/** The signature of every entry point, as Windows exports it: stdcall, four bytes an argument. */
const ARGUMENTS = {
    ApplyPatchToFileA: 4, ApplyPatchToFileW: 4, ApplyPatchToFileExA: 6, ApplyPatchToFileExW: 6,
    ApplyPatchToFileByHandles: 4, ApplyPatchToFileByHandlesEx: 6, ApplyPatchToFileByBuffers: 11,
    TestApplyPatchToFileA: 3, TestApplyPatchToFileW: 3, TestApplyPatchToFileByHandles: 3,
    TestApplyPatchToFileByBuffers: 6, GetFilePatchSignatureA: 9, GetFilePatchSignatureW: 9,
    GetFilePatchSignatureByHandle: 9, GetFilePatchSignatureByBuffer: 10,
    NormalizeFileForPatchSignature: 10,
};

/**
 * @param {Record<string, Uint8Array>} initial @param {4 | 8} [pointerSize]
 * @param {number} [origin]  where memory begins
 */
function setup(initial = {}, pointerSize = 4, origin = 0){
    const directories = new Set(['c:', 'c:\\dir']);
    /** @type {Map<string, Uint8Array>} */
    const store = new Map(
        Object.entries(initial).map(([path, bytes])=>[path.toLowerCase(), bytes]));
    /** @type {Map<string, number>} */
    const modified = new Map();
    const memory = new Uint8Array(0x10000);
    /** @type {Map<number, { path: string, node: { key: string }, position: number }>} */
    const handles = new Map();
    /** @type {number[][]} */
    const progress = [];
    /** @type {{ onProgress?: () => void }} */
    const hooks = {};
    const state = { lastError: 0xdeadbeef, cancelAt: -1, next: origin + 0x1000,
        heap: origin + 0x8000 };
    /** @param {string} path */
    const parent = path=>path.slice(0, Math.max(0, path.lastIndexOf('\\'))).toLowerCase();

    const files = {
        /** @param {string} path */
        stat(path){
            const key = path.toLowerCase();
            if (directories.has(key))
            {
                return { exists: true, isDirectory: true, size: 0 };
            }
            const bytes = store.get(key);
            return bytes ? { exists: true, isDirectory: false, size: bytes.length } : null;
        },
        /** @param {string} path @param {{ create?: boolean, truncate?: boolean }} mode */
        open(path, mode){
            const key = path.toLowerCase();
            if (!store.has(key) && (!mode.create || !directories.has(parent(path))))
            {
                return null;
            }
            if (mode.truncate || !store.has(key))
            {
                store.set(key, new Uint8Array(0));
            }
            return { key };
        },
        /** @param {{ key: string }} node @param {number} offset @param {number} length */
        read: (node, offset, length)=>
            /** @type {Uint8Array} */ (store.get(node.key)).slice(offset, offset + length),
        readInto: readIntoPieces(node=>/** @type {Uint8Array} */ (store.get(node.key))),
        /** @param {{ key: string }} node @param {number} offset @param {Uint8Array} bytes */
        write(node, offset, bytes){
            const was = /** @type {Uint8Array} */ (store.get(node.key));
            const next = new Uint8Array(Math.max(was.length, offset + bytes.length));
            next.set(was);
            next.set(bytes, offset);
            store.set(node.key, next);
            return bytes.length;
        },
        /** @param {{ key: string }} node @param {number} size */
        truncate(node, size){
            store.set(node.key, /** @type {Uint8Array} */ (store.get(node.key)).slice(0, size));
        },
        close(){},
        /** @param {string} path */
        remove: path=>store.delete(path.toLowerCase()),
        /** @param {string} path @param {number} ms */
        setModified: (path, ms)=>{
            modified.set(path.toLowerCase(), ms);
            return true;
        },
    };

    const guest = guestOver(memory, pointerSize, [], 0, origin);
    const fns = createMspatchaFunctions({
        guest,
        setLastError: code=>{
            state.lastError = code >>> 0;
        },
        setLastErrorFor: (thread, code)=>{
            assert.equal(thread, 'caller', 'the error goes to the thread that called');
            state.lastError = code >>> 0;
        },
        files,
        handles: { file: handle=>handles.get(handle) ?? null },
        virtualAlloc: bytes=>{
            const at = state.heap;
            state.heap += bytes;
            return at;
        },
        call: (entry, args)=>{
            assert.equal(entry, 0x7000, 'the program\'s progress routine');
            hooks.onProgress?.();
            progress.push(args);
            return progress.length - 1 === state.cancelAt ? 0 : 1;
        },
        callerThread: ()=>'caller',
    });

    /** @param {Uint8Array} bytes */
    const plant = bytes=>{
        const at = state.next;
        memory.set(bytes, at - origin);
        state.next += bytes.length + 16;
        return at;
    };
    /** @param {string} text */
    const name = text=>plant(encodeAnsi(`${text}\0`));
    /** @param {string} text */
    const wideName = text=>plant(new Uint8Array(Uint16Array.from(`${text}\0`,
        c=>c.charCodeAt(0)).buffer));
    let nextHandle = 0x40;
    /** @param {string} path */
    const open = path=>{
        const handle = nextHandle++;
        handles.set(handle, { path, node: { key: path.toLowerCase() }, position: 0 });
        return handle;
    };
    /** @param {number} address */
    const u32 = address=>new DataView(memory.buffer).getUint32(address - origin, true);
    /** @param {string} api @param {number[]} args */
    const call = async(api, args)=>/** @type {any} */ (fns)[api].handler(args);
    return { fns, files, store, memory, state, progress, modified, handles, name, wideName, plant,
        open, u32, call, guest, hooks };
}

test('every entry point pops the arguments Windows\' signature has', ()=>{
    const { fns } = setup();
    assert.deepEqual(Object.fromEntries(Object.entries(fns).map(([api, entry])=>
        [api, argBytesOf(entry) / 4])), ARGUMENTS);
});

test('ApplyPatchToFileA writes the new file, dates it, and clears the last error', async()=>{
    const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD });
    const ok = await t.call('ApplyPatchToFileA', [t.name('C:\\dir\\patch.pa'),
        t.name('C:\\dir\\old.txt'), t.name('C:\\dir\\new.txt'), APPLY_OPTION.FAIL_IF_EXACT]);
    assert.equal(ok, 1);
    assert.equal(t.state.lastError, 0);
    assert.deepEqual(t.store.get('c:\\dir\\new.txt'), NEW);
    assert.equal(t.modified.get('c:\\dir\\new.txt'), TIME * 1000);
});

test('ApplyPatchToFileW reads its names as UTF-16', async()=>{
    const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD });
    assert.equal(await t.call('ApplyPatchToFileW', [t.wideName('C:\\dir\\patch.pa'),
        t.wideName('C:\\dir\\old.txt'), t.wideName('C:\\dir\\new.txt'), 0]), 1);
    assert.deepEqual(t.store.get('c:\\dir\\new.txt'), NEW);
});

test('a missing patch or old file, or a bad new path, fails before anything is made', async()=>{
    const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD });
    const target = t.name('C:\\dir\\new.txt');
    assert.equal(await t.call('ApplyPatchToFileA', [t.name('C:\\dir\\none.pa'),
        t.name('C:\\dir\\old.txt'), target, 0]), 0);
    assert.equal(t.state.lastError, ERROR_FILE_NOT_FOUND);
    assert.equal(await t.call('ApplyPatchToFileA', [t.name('C:\\dir\\patch.pa'),
        t.name('C:\\dir\\gone.txt'), target, 0]), 0);
    assert.equal(t.state.lastError, ERROR_FILE_NOT_FOUND);
    assert.equal(t.store.has('c:\\dir\\new.txt'), false);
    assert.equal(await t.call('ApplyPatchToFileA', [t.name('C:\\dir\\patch.pa'),
        t.name('C:\\dir\\old.txt'), t.name('up\\down\\left\\right'), 0]), 0);
    assert.equal(t.state.lastError, ERROR_PATH_NOT_FOUND);
});

test('a failed apply leaves its error and no new file', async()=>{
    const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\other.txt': ascii('another file') });
    assert.equal(await t.call('ApplyPatchToFileA', [t.name('C:\\dir\\patch.pa'),
        t.name('C:\\dir\\other.txt'), t.name('C:\\dir\\new.txt'), 0]), 0);
    assert.equal(t.state.lastError, PATCH_ERROR.WRONG_FILE);
    assert.equal(t.store.has('c:\\dir\\new.txt'), false);
    // A null old file where the patch needs one is a wrong file too.
    assert.equal(await t.call('ApplyPatchToFileA', [t.name('C:\\dir\\patch.pa'), 0,
        t.name('C:\\dir\\new.txt'), 0]), 0);
    assert.equal(t.state.lastError, PATCH_ERROR.WRONG_FILE);
});

test('ApplyPatchToFileExA tells its progress routine the start and the end, and stops on FALSE',
    async()=>{
        const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD });
        const args = [t.name('C:\\dir\\patch.pa'), t.name('C:\\dir\\old.txt'),
            t.name('C:\\dir\\new.txt'), 0, 0x7000, 0x1234];
        assert.equal(await t.call('ApplyPatchToFileExA', args), 1);
        assert.deepEqual(t.progress, [[0x1234, 0, NEW.length], [0x1234, NEW.length, NEW.length]]);

        t.progress.length = 0;
        t.store.delete('c:\\dir\\new.txt');
        t.state.cancelAt = 0;
        assert.equal(await t.call('ApplyPatchToFileExA', args), 0);
        assert.equal(t.state.lastError, ERROR_CANCELLED);
        assert.equal(t.store.has('c:\\dir\\new.txt'), false);
    });

test('ApplyPatchToFileByHandles cuts the new file, writes it whole and leaves it at its end',
    async()=>{
        const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD,
            'c:\\dir\\new.txt': new Uint8Array(100).fill(0x55) });
        const patch = t.open('c:\\dir\\patch.pa');
        const old = t.open('c:\\dir\\old.txt');
        const target = t.open('c:\\dir\\new.txt');
        assert.equal(await t.call('ApplyPatchToFileByHandles',
            [patch, old, target, APPLY_OPTION.FAIL_IF_EXACT]), 1);
        assert.equal(t.state.lastError, 0);
        assert.deepEqual(t.store.get('c:\\dir\\new.txt'), NEW, 'nothing of the longer file before');
        assert.equal(t.handles.get(target)?.position, NEW.length);
        assert.equal(t.handles.get(patch)?.position, 0);
        assert.equal(t.handles.get(old)?.position, 0);

        assert.equal(await t.call('TestApplyPatchToFileByHandles', [patch, old, 0]), 1);
        assert.equal(t.state.lastError, 0);
        assert.equal(await t.call('ApplyPatchToFileByHandles', [0x999, old, target, 0]), 0);
        assert.equal(t.state.lastError, ERROR_INVALID_HANDLE);
        assert.equal(await t.call('ApplyPatchToFileByHandlesEx',
            [patch, old, target, 0, 0x7000, 9]), 1);
        assert.deepEqual(t.progress.map(([context])=>context), [9, 9]);
    });

test('ApplyPatchToFileByHandles takes INVALID_HANDLE_VALUE for no old file', async()=>{
    const fresh = buildPatch({ flags: PLAIN, newBytes: NEW,
        oldFiles: [{ bytes: new Uint8Array(0), stream: storedStream(NEW) }] });
    const t = setup({ 'c:\\dir\\patch.pa': fresh, 'c:\\dir\\new.txt': new Uint8Array(0) });
    assert.equal(await t.call('ApplyPatchToFileByHandles', [t.open('c:\\dir\\patch.pa'),
        INVALID_HANDLE_VALUE, t.open('c:\\dir\\new.txt'), 0]), 1);
    assert.deepEqual(t.store.get('c:\\dir\\new.txt'), NEW);
});

test('TestApplyPatchToFileA reads the header against the old file and makes nothing', async()=>{
    const header = buildPatch({ flags: PLAIN, timestamp: TIME, newBytes: NEW, headerOnly: true,
        oldFiles: [{ bytes: OLD, stream: storedStream(NEW) }] });
    const t = setup({ 'c:\\dir\\header.pa': header, 'c:\\dir\\old.txt': OLD,
        'c:\\dir\\other.txt': ascii('not it') });
    assert.equal(await t.call('TestApplyPatchToFileA', [t.name('C:\\dir\\header.pa'),
        t.name('C:\\dir\\old.txt'), 0]), 1);
    assert.equal(t.state.lastError, 0);
    assert.equal(await t.call('TestApplyPatchToFileW', [t.wideName('C:\\dir\\header.pa'),
        t.wideName('C:\\dir\\other.txt'), 0]), 0);
    assert.equal(t.state.lastError, PATCH_ERROR.WRONG_FILE);
    assert.equal(t.store.size, 3);
});

test('buffer patches consume guest inputs before writing a size that aliases them', async()=>{
    const t = setup();
    const run = await trackedRun();
    t.guest.run = run;
    t.guest.contiguous = ()=>null;
    t.guest.view = ()=>assert.fail('joined a patch');
    t.guest.snapshot = ()=>assert.fail('snapshot without a callback');
    const patch = t.plant(PATCH);
    const old = t.plant(OLD);
    const slot = t.plant(new Uint8Array(4));
    assert.equal(await t.call('TestApplyPatchToFileByBuffers',
        [patch, PATCH.length, old, OLD.length, old, 0]), 1);
    assert.equal(t.u32(old), NEW.length);
    t.memory.set(OLD, old);
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 0, patch, 0, 0, 0, 0]), 1);
    assert.equal(t.u32(patch), NEW.length);
    const made = t.u32(slot);
    assert.deepEqual(t.memory.subarray(made, made + NEW.length), NEW);
    run.close();
});

test('a progress callback sees the size and can reuse both patch inputs', async()=>{
    const t = setup();
    const run = await trackedRun();
    t.guest.run = run;
    const patch = t.plant(PATCH);
    const old = t.plant(OLD);
    const size = t.plant(new Uint8Array(4));
    const slot = t.plant(new Uint8Array(4));
    const snapshot = t.guest.snapshot;
    /** @type {number[]} */
    const saved = [];
    t.guest.snapshot = (address, count, into)=>{
        assert.ok(into && liesIn(into, run.memory));
        saved.push(count);
        return snapshot(address, count, into);
    };
    t.hooks.onProgress = ()=>{
        assert.equal(run.count(), 1);
        assert.equal(saved.length, 2);
        assert.ok(saved[0] < PATCH.length);
        assert.equal(saved[1], OLD.length);
        assert.equal(t.u32(size), NEW.length);
        t.memory.fill(0, patch, patch + PATCH.length);
        t.memory.fill(0, old, old + OLD.length);
    };
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 0, size, 0, 0, 0x7000, 12]), 1);
    assert.deepEqual(t.progress, [[12, 0, NEW.length], [12, NEW.length, NEW.length]]);
    const made = t.u32(slot);
    assert.deepEqual(t.memory.subarray(made, made + NEW.length), NEW);
    run.close();
});

test('a short destination never stages either input or allocates decode storage', async()=>{
    const t = setup();
    const run = await trackedRun();
    t.guest.run = { ...run, place: ()=>assert.fail('premature allocation') };
    t.guest.snapshot = ()=>assert.fail('premature copy');
    const patch = t.plant(PATCH);
    const old = t.plant(OLD);
    const size = t.plant(new Uint8Array(4));
    const slot = t.plant(Uint8Array.of(0, 2, 0, 0));
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, NEW.length - 1, size, 0, 0, 0x7000, 0]), 0);
    assert.equal(t.state.lastError, ERROR_INSUFFICIENT_BUFFER);
    assert.equal(t.u32(size), NEW.length);
    assert.equal(t.progress.length, 0);
    run.close();
});

test('ApplyPatchToFileByBuffers: a buffer of its own, the size, the time', async()=>{
    const t = setup();
    const patch = t.plant(PATCH);
    const old = t.plant(OLD);
    const slot = t.plant(new Uint8Array(4));
    const size = t.plant(new Uint8Array(4));
    const time = t.plant(new Uint8Array(8));
    t.state.lastError = 0xdeadbeef;
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 0, size, time, 0, 0, 0]), 1);
    assert.equal(t.state.lastError, 0xdeadbeef, 'left alone on success');
    const made = t.u32(slot);
    assert.ok(made >= 0x8000, 'VirtualAlloc\'s memory');
    assert.deepEqual(t.memory.subarray(made, made + NEW.length), NEW);
    assert.equal(t.u32(size), NEW.length);
    const ticks = (BigInt(TIME) + 11644473600n) * 10000000n;
    assert.equal(t.u32(time), Number(ticks & 0xffffffffn));
    assert.equal(t.u32(time + 4), Number(ticks >> 32n));
});

test('ApplyPatchToFileByBuffers: the caller\'s buffer, too small, absent, or tested', async()=>{
    const t = setup();
    const patch = t.plant(PATCH);
    const old = t.plant(OLD);
    const buffer = t.plant(new Uint8Array(64));
    t.guest.snapshot = ()=>assert.fail('staged an input before checking capacity');
    const slot = t.plant(Uint8Array.from([buffer & 0xff, buffer >> 8, 0, 0]));
    const size = t.plant(new Uint8Array(4));
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 64, size, 0, 0, 0, 0]), 1);
    assert.equal(t.u32(slot), buffer, 'the pointer is not touched');
    assert.deepEqual(t.memory.subarray(buffer, buffer + NEW.length), NEW);

    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 8, size, 0, 0, 0, 0]), 0);
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, 0, 0,
        slot, 8, size, 0, 0, 0x7000, 0]), 0);
    assert.equal(t.progress.length, 0, 'capacity is checked before matching or calling back');
    assert.equal(t.state.lastError, ERROR_INSUFFICIENT_BUFFER);
    assert.equal(t.u32(size), NEW.length, 'the size is told all the same');

    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        0, 0, size, 0, 0, 0, 0]), 0);
    assert.equal(t.state.lastError, ERROR_INVALID_PARAMETER);
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        0, 0, size, 0, APPLY_OPTION.TEST_ONLY, 0, 0]), 1);

    t.memory.fill(0, size, size + 4);
    assert.equal(await t.call('TestApplyPatchToFileByBuffers',
        [patch, PATCH.length, old, OLD.length, size, 0]), 1);
    assert.equal(t.u32(size), NEW.length);
    assert.equal(await t.call('TestApplyPatchToFileByBuffers',
        [patch, PATCH.length, t.plant(ascii('wrong')), 5, 0, 0]), 0);
    assert.equal(t.state.lastError, PATCH_ERROR.WRONG_FILE);
});

test('GetFilePatchSignature: eight hex digits of CRC, thirty-two of MD5, by name, handle or buffer',
    async()=>{
        const t = setup({ 'c:\\dir\\file.bin': OLD });
        const buffer = t.plant(new Uint8Array(80));
        assert.equal(await t.call('GetFilePatchSignatureA', [t.name('C:\\dir\\file.bin'), 0, 0,
            0, 0, 0, 0, 9, buffer]), 1);
        const signature = decodeAnsi(t.memory.subarray(buffer, buffer + 8));
        assert.match(signature, /^[0-9a-f]{8}$/);
        assert.equal(t.memory[buffer + 8], 0);

        assert.equal(await t.call('GetFilePatchSignatureA', [t.name('C:\\dir\\file.bin'), 0, 0,
            0, 0, 0, 0, 8, buffer]), 0);
        assert.equal(t.state.lastError, ERROR_INSUFFICIENT_BUFFER);

        assert.equal(await t.call('GetFilePatchSignatureW', [t.wideName('C:\\dir\\file.bin'), 0, 0,
            0, 0, 0, 0, 9, buffer]), 1);
        assert.equal(String.fromCharCode(...new Uint16Array(t.memory.slice(buffer, buffer + 16)
            .buffer)), signature);

        assert.equal(await t.call('GetFilePatchSignatureByHandle', [t.open('c:\\dir\\file.bin'), 0,
            0, 0, 0, 0, 0, 9, buffer]), 1);
        assert.equal(decodeAnsi(t.memory.subarray(buffer, buffer + 8)), signature);

        // The first four bytes set aside: the same as the file with them zeroed.
        const zeroed = OLD.slice();
        zeroed.fill(0, 0, 4);
        const range = t.plant(Uint8Array.from([0, 0, 0, 0, 4, 0, 0, 0]));
        assert.equal(await t.call('GetFilePatchSignatureByBuffer', [t.plant(OLD), OLD.length,
            PATCH_OPTION.SIGNATURE_MD5, 0, 1, range, 0, 0, 33, buffer]), 1);
        const md5 = decodeAnsi(t.memory.subarray(buffer, buffer + 32));
        assert.match(md5, /^[0-9a-f]{32}$/);
        const other = t.plant(new Uint8Array(40));
        assert.equal(await t.call('GetFilePatchSignatureByBuffer', [t.plant(zeroed), OLD.length,
            PATCH_OPTION.SIGNATURE_MD5, 0, 0, 0, 0, 0, 33, other]), 1);
        assert.equal(decodeAnsi(t.memory.subarray(other, other + 32)), md5);
    });

test('a volume signature consumes ordered pieces once across a retried read', async()=>{
    const path = 'c:\\dir\\large';
    const file = Uint8Array.from({ length: 0x32000 }, (_, i)=>i * 43);
    const t = setup({ [path]: file });
    const output = t.plant(new Uint8Array(64));
    const args = [t.name(path), PATCH_OPTION.SIGNATURE_MD5, 0, 0, 0, 0, 0, 33, output];
    const read = t.files.read;
    let largest = 0;
    t.files.read = (node, from, size)=>{
        largest = Math.max(largest, size);
        return read(node, from, size);
    };
    // Standalone adapters without readInto still receive bounded reads.
    Object.assign(t.files, { readInto: undefined });
    assert.equal(await t.call('GetFilePatchSignatureA', args), 1);
    assert.equal(largest, 65536);
    const expected = t.memory.slice(output, output + 32);
    t.memory.fill(0, output, output + 32);
    largest = 0;
    Object.assign(t.files, {
        /** @param {unknown} node @param {number} offset @param {number} size
         * @param {(bytes: Uint8Array, at: number) => void} put */
        async readInto(node, offset, size, put){
            assert.equal(offset, 0);
            if (size === 64)
            {
                put(file.subarray(0, 64), 0);
                return size;
            }
            assert.equal(size, file.length);
            put(file.subarray(0, 1981), 0);
            await Promise.resolve();
            put(file.subarray(0, 4096), 0);
            put(file.subarray(4096), 4096);
            return file.length;
        },
    });
    assert.equal(await t.call('GetFilePatchSignatureA', args), 1);
    assert.equal(largest, 0);
    assert.deepEqual(t.memory.subarray(output, output + 32), expected);
});

test('a volume signature probes PE32 through the header tables alone', async()=>{
    const path = 'c:\\dir\\image';
    const file = tinyPe32();
    const t = setup({ [path]: file });
    t.files.read = ()=>assert.fail('the PE probe copied its input');
    const run = await trackedRun();
    t.guest.run = { ...run, place: ()=>assert.fail('a contiguous PE table was joined') };
    const read = t.files.readInto;
    t.files.readInto = (node, from, size, put)=>{
        assert.ok(size < file.length);
        return read(node, from, size, put);
    };
    const args = [t.open(path), 0, 0, 0, 0, 0, 0, 9, t.plant(new Uint8Array(9))];
    assert.equal(await t.call('GetFilePatchSignatureByHandle', args), 0);
    assert.equal(t.state.lastError, ERROR_CALL_NOT_IMPLEMENTED);
    run.close();
});

test('NormalizeFileForPatchSignature is refused', async()=>{
    const t = setup();
    assert.equal(await t.call('NormalizeFileForPatchSignature', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 0);
    assert.equal(t.state.lastError, ERROR_CALL_NOT_IMPLEMENTED);
});

test('past 4 GiB the buffer ApplyPatchToFileByBuffers makes is answered whole', async()=>{
    const origin = 2 ** 32 + 0x100000;
    const t = setup({}, 8, origin);
    const patch = t.plant(PATCH);
    const old = t.plant(OLD);
    const slot = t.plant(new Uint8Array(8));
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 0, 0, 0, 0, 0, 0]), 1);
    const made = t.u32(slot) + t.u32(slot + 4) * 2 ** 32;
    assert.ok(made >= origin + 0x8000, 'PBYTE, VirtualAlloc\'s memory, whole');
    assert.deepEqual(t.memory.subarray(made - origin, made - origin + NEW.length), NEW);
    const at = t.plant(new Uint8Array(64));
    t.memory.set(new Uint8Array(new BigUint64Array([BigInt(at)]).buffer), slot - origin);
    assert.equal(await t.call('ApplyPatchToFileByBuffers', [patch, PATCH.length, old, OLD.length,
        slot, 64, 0, 0, 0, 0, 0]), 1, 'the caller\'s own buffer, read whole');
    assert.deepEqual(t.memory.subarray(at - origin, at - origin + NEW.length), NEW);
});

test('a full disk deletes a failed named patch and never dates it', async()=>{
    const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD });
    let closed = 0;
    t.files.close = ()=>{
        closed++;
    };
    t.files.write = ()=>{
        throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
    };
    const out = 'c:\\dir\\new.txt';
    assert.equal(await t.call('ApplyPatchToFileA', [t.name('c:\\dir\\patch.pa'),
        t.name('c:\\dir\\old.txt'), t.name(out), 0]), 0);
    assert.equal(t.state.lastError, 112);
    assert.equal(closed, 3);
    assert.equal(t.store.has(out), false);
    assert.equal(t.modified.size, 0);
});

test('patching by handle stops at the last byte written on a short write', async()=>{
    const out = 'c:\\dir\\new.txt';
    const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD, [out]: OLD });
    const target = t.open(out);
    const write = t.files.write;
    t.files.write = (node, offset, bytes)=>write(node, offset, bytes.subarray(0, 3));
    const args = [t.open('c:\\dir\\patch.pa'), t.open('c:\\dir\\old.txt'), target, 0];
    assert.equal(await t.call('ApplyPatchToFileByHandles', args), 0);
    assert.equal(t.state.lastError, 112);
    assert.equal(t.handles.get(target)?.position, 3);
    assert.deepEqual(t.store.get(out)?.subarray(0, 3), NEW.subarray(0, 3));
    assert.equal(t.modified.size, 0);
    t.store.set(out, new Uint8Array(100));
    t.files.write = write;
    t.files.truncate = ()=>{
        throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
    };
    assert.equal(await t.call('ApplyPatchToFileByHandles', args), 0);
    assert.equal(t.state.lastError, 112);
    assert.equal(t.handles.get(target)?.position, NEW.length);
});

test('by name and handle, only the matching delta reaches LZXD, in split chunks', async()=>{
    const bytes = Uint8Array.from({ length: 32768 + 100 }, (_, i)=>i * 3);
    const first = writer();
    first.bits(0, 1);
    first.bits(3, 3);
    first.bits(bytes.length, 24);
    first.raw([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, ...bytes.subarray(0, 32768)]);
    const second = writer();
    second.bytes([...bytes.subarray(32768)]);
    const stream = lzxdStream([first.done(), second.done()]);
    const patch = buildPatch({ flags: PLAIN, newBytes: bytes,
        oldFiles: [{ bytes: NEW, stream: new Uint8Array(30000) }, { bytes: OLD, stream }] });
    const path = 'c:\\dir\\large.pa';
    const old = 'c:\\dir\\old';
    const out = 'c:\\dir\\out';
    const t = setup({ [path]: patch, [old]: OLD, [out]: NEW });
    const run = await trackedRun();
    /** @type {number[]} */
    const placed = [];
    t.guest.run = { ...run, place: size=>{
        placed.push(size);
        return run.place(size);
    } };
    t.files.read = ()=>assert.fail('read a whole volume file');
    const start = patch.length - stream.length - 4;
    Object.assign(t.files, {
        /** @param {{key: string}} node @param {number} offset @param {number} size
         * @param {(bytes: Uint8Array, at: number) => void} put */
        async readInto(node, offset, size, put){
            const data = /** @type {Uint8Array} */ (t.store.get(node.key));
            assert.ok(offset === 0 || offset === start, 'no read of the other delta');
            for (let at = 0; at < size;)
            {
                const end = Math.min(size, at + (at ? 257 : 1));
                const part = data.slice(offset + at, offset + end);
                put(part, at);
                part.fill(0);
                if (at === 0)
                {
                    await Promise.resolve();
                    put(data.subarray(offset, offset + 1), 0);
                }
                at = end;
            }
            return size;
        },
    });
    assert.equal(await t.call('ApplyPatchToFileA', [t.name(path), t.name(old), t.name(out), 0]), 1);
    assert.deepEqual(t.store.get(out), bytes);
    assert.equal(run.count(), 0);
    assert.ok(placed.every(size=>size <= bytes.length), 'no placement for the entire patch');
    const target = t.open(out);
    assert.equal(await t.call('ApplyPatchToFileByHandles', [t.open(path), t.open(old), target,
        0]), 1);
    assert.deepEqual(t.store.get(out), bytes);
    assert.equal(t.handles.get(target)?.position, bytes.length);
    patch[start - 1] ^= 1;
    assert.equal(await t.call('TestApplyPatchToFileA', [t.name(path), t.name(old), 0]), 0);
    assert.equal(t.state.lastError, PATCH_ERROR.CORRUPT, 'even the skipped stream is checked');
    run.close();
});

test('testing a patch never stages a large reference and a refused apply gives it back', async()=>{
    const bytes = new Uint8Array(1 << 20).fill(17);
    const patch = buildPatch({ flags: PLAIN, newBytes: NEW,
        oldFiles: [{ bytes, stream: storedStream(NEW) }] });
    const path = 'c:\\dir\\p';
    const old = 'c:\\dir\\o';
    const out = 'c:\\dir\\n';
    const t = setup({ [path]: patch, [old]: bytes });
    const run = await trackedRun();
    const seen = /** @type {number[]} */ ([]);
    t.guest.run = { ...run, place: size=>{
        seen.push(size);
        if (size === bytes.length)
        {
            throw new NoRoom('test', size, 'not-ready');
        }
        return run.place(size);
    } };
    t.files.read = ()=>assert.fail('materialised a volume file');
    const args = [t.name(path), t.name(old)];
    assert.equal(await t.call('TestApplyPatchToFileA', [...args, 0]), 1);
    assert.deepEqual(seen, []);
    assert.equal(await t.call('ApplyPatchToFileA', [...args, t.name(out), 0]), 0);
    assert.equal(t.state.lastError, 8);
    assert.equal(t.store.has(out), false);
    assert.equal(run.count(), 0);
    run.close();
});

test('a progress callback cannot change the matching stream or its reference', async()=>{
    const path = 'c:\\dir\\p';
    const old = 'c:\\dir\\o';
    const out = 'c:\\dir\\n';
    const patch = buildPatch({ flags: PLAIN, newBytes: NEW,
        oldFiles: [{ bytes: OLD, stream: storedStream(NEW),
            retain: [{ oldOffset: 0, newOffset: 0, length: 3 }] }] });
    const t = setup({ [path]: patch, [old]: OLD.slice() });
    const run = await trackedRun();
    t.guest.run = run;
    t.hooks.onProgress = ()=>{
        t.store.get(path)?.fill(0);
        t.store.get(old)?.fill(0);
    };
    assert.equal(await t.call('ApplyPatchToFileExA', [t.name(path), t.name(old), t.name(out),
        0, 0x7000, 0]), 1);
    assert.deepEqual(t.store.get(out), NEW);
    run.close();
});

test('a failed patch keeps an existing destination and its position, including aliases', async()=>{
    const patch = 'c:\\dir\\p';
    const old = 'c:\\dir\\o';
    const out = 'c:\\dir\\n';
    const t = setup({ [patch]: PATCH, [old]: OLD, [out]: OLD });
    const target = t.open(out);
    const handle = t.handles.get(target);
    assert.ok(handle);
    handle.position = 6;
    const args = [t.open(patch), t.open(old), target, 0];
    assert.equal(await t.call('ApplyPatchToFileByHandles', [0x999, ...args.slice(1)]), 0);
    assert.equal(handle.position, 6);
    assert.deepEqual(t.store.get(out), OLD);
    t.state.cancelAt = 0;
    assert.equal(await t.call('ApplyPatchToFileByHandlesEx', [...args, 0x7000, 0]), 0);
    assert.equal(handle.position, 6);
    assert.deepEqual(t.store.get(out), OLD);
    const write = t.files.write;
    t.files.write = ()=>{
        throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
    };
    assert.equal(await t.call('ApplyPatchToFileByHandles', args), 0);
    assert.equal(handle.position, 6);
    assert.deepEqual(t.store.get(out), OLD);
    const names = [t.name(patch), t.name(old), t.name(out), 0];
    assert.equal(await t.call('ApplyPatchToFileA', names), 0);
    assert.deepEqual(t.store.get(out), OLD);
    t.files.write = write;
    assert.equal(await t.call('ApplyPatchToFileByHandles', [args[0], target, target, 0]), 1);
    assert.deepEqual(t.store.get(out), NEW);
});

test('a short named replacement deletes mixed contents and a named input alias is refused',
    async()=>{
        const path = 'c:\\dir\\p';
        const old = 'c:\\dir\\o';
        const out = 'c:\\dir\\n';
        const t = setup({ [path]: PATCH, [old]: OLD, [out]: OLD });
        const write = t.files.write;
        t.files.write = (node, at, bytes)=>write(node, at, bytes.subarray(0, 3));
        const args = [t.name(path), t.name(old)];
        assert.equal(await t.call('ApplyPatchToFileA', [...args, t.name(out), 0]), 0);
        assert.equal(t.state.lastError, 112);
        assert.equal(t.store.has(out), false);
        assert.equal(await t.call('ApplyPatchToFileA', [...args, t.name(old.toUpperCase()), 0]), 0);
        assert.equal(t.state.lastError, 32);
        assert.deepEqual(t.store.get(old), OLD);
        Object.assign(t.files, { fileId: (/** @type {string} */ name)=>name === path ? 1 : 2 });
        assert.equal(await t.call('ApplyPatchToFileA', [...args, t.name(out), 0]), 0);
        assert.equal(t.state.lastError, 32);
        assert.deepEqual(t.store.get(old), OLD);
    });

test('a new file not fetched yet is brought in before it is written over, by name and handle',
    async()=>{
        const out = 'c:\\dir\\new.txt';
        for (const by of ['name', 'handle'])
        {
            const t = setup({ 'c:\\dir\\patch.pa': PATCH, 'c:\\dir\\old.txt': OLD,
                [out]: new Uint8Array(100) });
            const { write } = t.files;
            let absent = true;
            t.files.write = (node, at, bytes)=>{
                if (absent && node.key === out)
                {
                    throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks: [] });
                }
                return write(node, at, bytes);
            };
            /** @param {any} node @param {number} at @param {Uint8Array} bytes */
            const writeOrFetch = async(node, at, bytes)=>{
                await Promise.resolve();
                absent = false;
                return t.files.write(node, at, bytes);
            };
            Object.assign(t.files, { writeOrFetch });
            assert.equal(await (by === 'name'
                ? t.call('ApplyPatchToFileA', [t.name('c:\\dir\\patch.pa'),
                    t.name('c:\\dir\\old.txt'), t.name(out), 0])
                : t.call('ApplyPatchToFileByHandles', [t.open('c:\\dir\\patch.pa'),
                    t.open('c:\\dir\\old.txt'), t.open(out), 0])), 1, by);
            assert.deepEqual(t.store.get(out), NEW, by);
        }
    });
