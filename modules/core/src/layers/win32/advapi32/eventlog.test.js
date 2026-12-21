/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestOver, readIntoPieces } from '../common/guest.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEventLogFunctions } from './eventlog.js';
import { argBytesOf } from '../../../system/signature.js';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;

/**
 * @param {Partial<import('./eventlog.js').EventLogHost> & { pointerSize?: 4 | 8,
 *     size?: number }} [more]
 *     What a test adds to the host, the process's width, which its guest is,
 *     and the size of its memory.
 */
function setup({ pointerSize = 4, size = 0x1000, ...more } = {}){
    const bytes = new Uint8Array(size);
    /** @type {number[]} */
    const errors = [];
    /** @type {Map<number, { type: string, object: any }>} */
    const table = new Map();
    let next = 4;
    const fns = /** @type {Record<string, any>} */ (createEventLogFunctions({
        guest: guestOver(bytes, pointerSize),
        setLastError: code=>errors.push(code),
        now: ()=>1000,
        computerName: 'HOST',
        handles: {
            open(type, object){
                table.set(next, { type, object });
                next += 4;
                return next - 4;
            },
            resolve(handle, type){
                const entry = table.get(handle);
                if (!entry || (type && entry.type !== type))
                {
                    throw new Error('bad handle');
                }
                return entry.object;
            },
            close(handle){
                return table.delete(handle);
            },
        },
        ...more,
    }));
    return { bytes, errors, fns, table };
}

test('activity ids stay with each thread when another reuses its number', ()=>{
    const first = { id: 1 };
    let thread = first;
    const { bytes, fns } = setup({ currentThread: ()=>thread });
    const control = fns.EventActivityIdControl.handler;
    bytes.fill(7, 0x600, 0x610);
    assert.equal(control([2, 0x600]), 0);
    thread = { id: 1 };
    assert.equal(control([1, 0x600]), 0);
    assert.deepEqual(bytes.slice(0x600, 0x610), new Uint8Array(16));
    thread = first;
    assert.equal(control([1, 0x600]), 0);
    assert.deepEqual(bytes.slice(0x600, 0x610), new Uint8Array(16).fill(7));
});

test('a source is registered, reported to and let go', ()=>{
    const { bytes, errors, fns, table } = setup();
    bytes.set([...'IDriver\0'].map(character=>character.charCodeAt(0)), 0x100);
    const log = fns.RegisterEventSourceA.handler([0, 0x100]);
    assert.notEqual(log, 0);
    assert.equal(table.get(log)?.object.source, 'IDriver', 'the name is kept for the handle');
    assert.equal(fns.ReportEventA.handler([log, 1, 0, 0x1000, 0, 0, 0, 0, 0]), 1);
    assert.equal(fns.DeregisterEventSource.handler([log]), 1);
    assert.equal(table.has(log), false);
    assert.equal(fns.DeregisterEventSource.handler([log]), 0, 'once');
    assert.equal(errors.at(-1), ERROR_INVALID_HANDLE);
    assert.equal(fns.ReportEventA.handler([log, 1, 0, 0x1000, 0, 0, 0, 0, 0]), 0,
        'and not reported to after');
    assert.equal(errors.at(-1), ERROR_INVALID_HANDLE);
});

test('a source without a name is refused, the wide form reads UTF-16, calls are stdcall',
    ()=>{
        const { bytes, errors, fns, table } = setup();
        assert.equal(fns.RegisterEventSourceA.handler([0, 0]), 0);
        assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
        bytes.set([0x41, 0, 0x42, 0, 0, 0], 0x200);
        const log = fns.RegisterEventSourceW.handler([0, 0x200]);
        assert.equal(table.get(log)?.object.source, 'AB');
        assert.deepEqual([argBytesOf(fns.RegisterEventSourceA),
            argBytesOf(fns.DeregisterEventSource),
            argBytesOf(fns.ReportEventA), argBytesOf(fns.ReportEventW)], [8, 4, 36, 36]);
    });

test('an event reported is read back as an EVENTLOGRECORD, oldest first, then the end', ()=>{
    const { bytes, errors, fns } = setup();
    const view = new DataView(bytes.buffer);
    bytes.set([...'MySource\0'].map(character=>character.charCodeAt(0)), 0x100);
    bytes.set([...'hello\0'].map(character=>character.charCodeAt(0)), 0x140);
    view.setUint32(0x180, 0x140, true);
    const log = fns.RegisterEventSourceA.handler([0, 0x100]);
    assert.equal(fns.ReportEventA.handler([log, 2, 7, 42, 0, 1, 0, 0x180, 0]), 1);
    const reader = fns.OpenEventLogA.handler([0, 0x100]);
    view.setUint32(0x300, 0, true);
    assert.equal(fns.GetNumberOfEventLogRecords.handler([reader, 0x300]), 1);
    assert.equal(view.getUint32(0x300, true), 1, 'an unknown source writes to Application');
    const READ = 0x304;
    const NEEDED = 0x308;
    assert.equal(fns.ReadEventLogA.handler([reader, 5, 0, 0x400, 8, READ, NEEDED]), 0);
    assert.equal(errors.at(-1), 122);
    const length = view.getUint32(NEEDED, true);
    assert.equal(fns.ReadEventLogA.handler([reader, 5, 0, 0x400, 0x400, READ, NEEDED]), 1);
    assert.equal(view.getUint32(READ, true), length);
    assert.deepEqual([view.getUint32(0x400, true), view.getUint32(0x404, true),
        view.getUint32(0x408, true), view.getUint32(0x414, true), view.getUint16(0x418, true),
        view.getUint16(0x41a, true), view.getUint16(0x41c, true)],
    [length, 0x654c664c, 1, 42, 2, 1, 7], 'length, signature, number, id, type, strings, category');
    assert.equal(view.getUint32(0x400 + length - 4, true), length, 'the length again at its end');
    const strings = 0x400 + view.getUint32(0x424, true);
    assert.equal(String.fromCharCode(...bytes.subarray(strings, strings + 5)), 'hello');
    assert.equal(fns.ReadEventLogA.handler([reader, 5, 0, 0x400, 0x400, READ, NEEDED]), 0);
    assert.equal(errors.at(-1), 38, 'ERROR_HANDLE_EOF');
    assert.equal(fns.ReadEventLogA.handler([reader, 3, 0, 0x400, 0x400, READ, NEEDED]), 0,
        'sequential and seek at once');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(fns.ClearEventLogA.handler([reader, 0]), 1);
    fns.GetNumberOfEventLogRecords.handler([reader, 0x300]);
    assert.equal(view.getUint32(0x300, true), 0);
});

test('an error event is told to the run with its source, id and strings; others are not', ()=>{
    /** @type {any[]} */
    const told = [];
    const { bytes, fns } = setup({ reportError: (source, id, strings)=>told.push([source, id,
        strings]) });
    const view = new DataView(bytes.buffer);
    bytes.set([...'.NET Runtime\0'].map(character=>character.charCodeAt(0)), 0x100);
    bytes.set([...'internal error\0'].map(character=>character.charCodeAt(0)), 0x140);
    view.setUint32(0x180, 0x140, true);
    const log = fns.RegisterEventSourceA.handler([0, 0x100]);
    assert.equal(fns.ReportEventA.handler([log, 1, 0, 1023, 0, 1, 0, 0x180, 0]), 1);
    assert.equal(fns.ReportEventA.handler([log, 4, 0, 1000, 0, 1, 0, 0x180, 0]), 1);
    assert.deepEqual(told, [['.NET Runtime', 1023, ['internal error']]],
        'EVENTLOG_ERROR_TYPE alone');
});

test('the System log opens on its service\'s start, whatever the case of its name', ()=>{
    const { bytes, fns } = setup();
    const view = new DataView(bytes.buffer);
    bytes.set([...'SYSTEM\0'].map(character=>character.charCodeAt(0)), 0x100);
    const log = fns.OpenEventLogA.handler([0, 0x100]);
    assert.equal(fns.ReadEventLogA.handler([log, 9, 0, 0x400, 0x400, 0x304, 0x308]), 1);
    assert.equal(view.getUint32(0x414, true), 0x80001775, 'EVENT_EventlogStarted');
    assert.equal(view.getUint32(0x430, true), 24, 'its 24 bytes of data');
});

test('a trace session starts once under its name, and the kernel logger only as itself', ()=>{
    const { bytes, fns } = setup();
    const view = new DataView(bytes.buffer);
    const properties = 0x400;
    bytes.fill(0, properties, properties + 140);
    view.setUint32(properties, 140, true);
    view.setUint32(properties + 112, 120, true);
    view.setUint32(properties + 108, 128, true);
    bytes.set([...'wine\0'].map(character=>character.charCodeAt(0)), 0x100);
    // {9e814aad-3204-11d2-9a82-006008a86939}, laid out as a GUID is.
    bytes.set([0xad, 0x4a, 0x81, 0x9e, 0x04, 0x32, 0xd2, 0x11, 0x9a, 0x82, 0x00, 0x60, 0x08,
        0xa8, 0x69, 0x39], properties + 24);
    assert.equal(fns.StartTraceA.handler([0x300, 0x100, properties]), 87);
    bytes.fill(0, properties + 24, properties + 40);
    assert.equal(fns.StartTraceA.handler([0x300, 0x100, properties]), 0);
    assert.equal(fns.StartTraceA.handler([0x300, 0x100, properties]), 183, 'already there');
    assert.equal(fns.ControlTraceA.handler([view.getUint32(0x300, true), 0, 0x100, properties, 1]),
        0);
    assert.equal(fns.StartTraceA.handler([0x300, 0x100, properties]), 0, 'stopped, it starts');
    const handle = view.getUint32(0x300, true);
    assert.equal(fns.QueryTraceA.handler([handle, 0, 0, properties]), 0);
    assert.equal(fns.FlushTraceA.handler([0, 0, 0x100, properties]), 0, 'by name');
    assert.equal(fns.EnableTrace.handler([1, 0, 0, 0x200, handle, 0]), 0);
    assert.equal(fns.EnableTraceEx2.handler([handle, 0, 0x200, 1, 4]), 0);
    assert.equal(fns.StopTraceA.handler([0, 0, 0x100, properties]), 0);
    assert.equal(fns.StopTraceA.handler([0, 0, 0x100, properties]), 4201,
        'ERROR_WMI_INSTANCE_NOT_FOUND: the session is not running');
    assert.equal(fns.EnableTrace.handler([1, 0, 0, 0x200, handle, 0]), 4201);
    assert.equal(fns.StopTraceA.handler([0, 0, 0, properties]), 87, 'neither handle nor name');
});

test('a trace has no consumer: OpenTrace answers the invalid handle and why', ()=>{
    const { fns } = setup();
    assert.equal(fns.OpenTraceW.handler([0x400]) >>> 0, 0xffffffff);
    assert.equal(fns.ProcessTrace.handler([0x300, 1, 0, 0]), 6);
    assert.equal(fns.CloseTrace.handler([1, 0]), 6);
});

test('a 64-bit trace provider\'s registrations are two quadwords each', ()=>{
    // TRACE_GUID_REGISTRATION at 64 bits: LPCGUID at 0, HANDLE at 8, sixteen
    // bytes a registration. In the 32-bit layout the handle went into the GUID
    // pointer's upper half, and the second registration's into the first's handle.
    const { bytes, fns } = setup({ pointerSize: 8 });
    const view = new DataView(bytes.buffer);
    bytes.fill(0xaa, 0x500, 0x548);
    view.setBigUint64(0x500, 0x520n, true);
    view.setBigUint64(0x510, 0x530n, true);
    assert.equal(fns.RegisterTraceGuidsW.handler([0x401000, 0, 0x520, 2, 0x500, 0, 0, 0x540]), 0);
    const handle = view.getBigUint64(0x540, true);
    assert.notEqual(handle, 0n);
    assert.deepEqual([0x500, 0x508, 0x510, 0x518].map(at=>view.getBigUint64(at, true)),
        [0x520n, handle, 0x530n, handle], 'the pointers whole, each handle beside its own');
    assert.equal(view.getUint32(0x520, true), 0xaaaaaaaa, 'nothing past the registrations');
});

test('a classic trace provider registers, is never enabled, and unregisters', ()=>{
    const { bytes, fns } = setup();
    const view = new DataView(bytes.buffer);
    // TRACE_GUID_REGISTRATION at 0x500: a GUID pointer, then the handle filled in.
    view.setUint32(0x500, 0x520, true);
    assert.equal(fns.RegisterTraceGuidsW.handler([0x401000, 0, 0x520, 1, 0x500, 0, 0, 0x540]), 0);
    const handle = view.getUint32(0x540, true);
    assert.notEqual(handle, 0);
    assert.equal(view.getUint32(0x504, true), handle, 'each registration given its handle');
    assert.equal(fns.RegisterTraceGuidsW.handler([0, 0, 0x520, 0, 0, 0, 0, 0x540]), 87,
        'no request routine');
    assert.equal(fns.GetTraceLoggerHandle.handler([0x600]) >>> 0, 0xffffffff);
    assert.equal(fns.GetTraceEnableLevel.handler([1, 0]), 0);
    assert.equal(fns.TraceEvent.handler([1, 0, 0x600]), 6, 'no session is anyone\'s logger');
    assert.equal(argBytesOf(fns.TraceMessage), 0, 'cdecl');
    assert.equal(fns.UnregisterTraceGuids.handler([handle, 0]), 0);
    assert.equal(fns.UnregisterTraceGuids.handler([handle, 0]), 87);
});

test('an event of a registered provider goes nowhere and succeeds; activity ids per thread', ()=>{
    const { bytes, fns } = setup();
    const view = new DataView(bytes.buffer);
    assert.equal(fns.EventRegister.handler([0x520, 0, 0, 0x540]), 0);
    const handle = view.getUint32(0x540, true);
    assert.equal(fns.EventWrite.handler([handle, 0, 0x560, 0, 0]), 0);
    assert.equal(fns.EventWrite.handler([handle, 0, 0, 0, 0]), 87, 'no descriptor');
    assert.equal(fns.EventWrite.handler([handle + 99, 0, 0x560, 0, 0]), 6);
    assert.equal(fns.EventWriteTransfer.handler([handle, 0, 0x560, 0, 0, 0, 0]), 0);
    assert.equal(fns.EventSetInformation.handler([handle, 0, 2, 0x560, 4]), 0);

    bytes.fill(0xaa, 0x600, 0x610);
    assert.equal(fns.EventActivityIdControl.handler([1, 0x600]), 0);
    assert.ok(bytes.subarray(0x600, 0x610).every(byte=>byte === 0), 'GUID_NULL to begin with');
    assert.equal(fns.EventActivityIdControl.handler([3, 0x600]), 0, 'CREATE');
    const made = bytes.slice(0x600, 0x610);
    assert.ok(made.some(byte=>byte !== 0));
    assert.equal(fns.EventActivityIdControl.handler([2, 0x600]), 0, 'SET');
    bytes.fill(0, 0x600, 0x610);
    assert.equal(fns.EventActivityIdControl.handler([1, 0x600]), 0);
    assert.deepEqual(bytes.slice(0x600, 0x610), made);
    assert.equal(fns.EventActivityIdControl.handler([9, 0x600]), 87);
});

test('a backup the volume holds in pieces is parsed as it is read, in no program memory',
    ()=>{
        // The event log service reads a backup into its own memory: not the
        // program's heap, and no copy of the file whole; a record that spans
        // the volume's pieces is gathered on its own.
        /** @type {Map<string, Uint8Array>} */
        const stored = new Map();
        let largest = 0;
        const files = {
            /** @param {string} path */
            stat: path=>(stored.has(path)
                ? { exists: true, isDirectory: false,
                    size: /** @type {Uint8Array} */ (stored.get(path)).length }
                : null),
            /** @param {string} path */
            open: path=>{
                stored.set(path, stored.get(path) ?? new Uint8Array(0));
                return { path };
            },
            read: ()=>{
                throw new Error('a whole-file copy');
            },
            readInto: readIntoPieces(node=>/** @type {Uint8Array} */ (stored.get(node.path))),
            /** @param {{ path: string }} node @param {number} offset @param {Uint8Array} bytes */
            write: (node, offset, bytes)=>{
                largest = Math.max(largest, bytes.length);
                const held = /** @type {Uint8Array} */ (stored.get(node.path));
                const grown = new Uint8Array(Math.max(held.length, offset + bytes.length));
                grown.set(held);
                grown.set(bytes, offset);
                stored.set(node.path, grown);
                return bytes.length;
            },
            close(){},
        };
        const { bytes, fns } = setup({ size: 4 << 20, files: /** @type {any} */ (files) });
        const SOURCE = 0x100;
        const FILE = 0x200;
        const DATA = 0x10000;
        const DATA_BYTES = 100 << 10;
        const PATH = 'C:\\app.evt';
        bytes.set([...'Application\0'].map(character=>character.charCodeAt(0)), SOURCE);
        bytes.set([...`${PATH}\0`].map(character=>character.charCodeAt(0)), FILE);
        bytes.fill(0x5a, DATA, DATA + DATA_BYTES);
        const log = fns.RegisterEventSourceA.handler([0, SOURCE]);
        for (let i = 0; i < 12; i++)
        {
            assert.equal(fns.ReportEventA.handler([log, 4, 0, 1000 + i, 0, 0, DATA_BYTES, 0, DATA]),
                1);
        }
        fns.DeregisterEventSource.handler([log]);
        const opened = fns.OpenEventLogA.handler([0, SOURCE]);
        assert.equal(fns.BackupEventLogA.handler([opened, FILE]), 1);
        fns.CloseEventLog.handler([opened]);
        const saved = /** @type {Uint8Array} */ (stored.get(PATH));
        assert.ok(saved.length > 1 << 20, 'a file past a mebibyte');
        assert.ok(largest < 2 * DATA_BYTES, `written a record at a time: ${largest} at once`);
        const backup = fns.OpenBackupEventLogA.handler([0, FILE]);
        assert.notEqual(backup, 0);
        const COUNT = 0x700;
        assert.equal(fns.GetNumberOfEventLogRecords.handler([backup, COUNT]), 1);
        assert.equal(new DataView(bytes.buffer).getUint32(COUNT, true), 12);
        const READ = 0x40000;
        const NEEDED = 0x800;
        assert.equal(fns.ReadEventLogA.handler([backup, 0x0001 | 0x0004, 0, READ, 200 << 10,
            NEEDED, NEEDED + 4]), 1, 'a record read back');
        assert.equal(new DataView(bytes.buffer).getUint32(READ + 20, true) & 0xffff, 1000,
            'the first, whole: its event id');
        assert.equal(bytes[READ + new DataView(bytes.buffer).getUint32(READ + 52, true) + 99],
            0x5a, 'and its data');
        fns.CloseEventLog.handler([backup]);
    });

test('a numeric thread activity ends with its owner, leaving the unthreaded id intact', ()=>{
    /** @type {(thread: any) => void} */
    let end = ()=>assert.fail('no listener');
    /** @type {number | null} */
    let current = null;
    const { bytes, fns } = setup({ currentThread: ()=>current,
        onThreadEnd: (/** @type {any} */ listener)=>{ end = listener; } });
    const control = fns.EventActivityIdControl.handler;
    bytes.fill(7, 0x600, 0x610);
    control([2, 0x600]);
    current = 4;
    control([2, 0x600]);
    end(4);
    control([1, 0x600]);
    assert.deepEqual(bytes.slice(0x600, 0x610), new Uint8Array(16));
    current = null;
    control([1, 0x600]);
    assert.deepEqual(bytes.slice(0x600, 0x610), new Uint8Array(16).fill(7));
});

test('a failed backup preserves the live event log and closes the partial file', ()=>{
    let closed = 0;
    let removed = 0;
    const files = {
        stat: ()=>null, open: ()=>({}), close: ()=>{ closed++; },
        remove: ()=>{ removed++; return true; }, write: ()=>0,
    };
    const { bytes, fns, errors } = setup({ files: /** @type {any} */ (files) });
    bytes.set([...'System\0'].map(c=>c.charCodeAt(0)), 0x100);
    bytes.set([...'C:\\system.evt\0'].map(c=>c.charCodeAt(0)), 0x200);
    const log = fns.OpenEventLogA.handler([0, 0x100]);
    const count = ()=>{
        assert.equal(fns.GetNumberOfEventLogRecords.handler([log, 0x400]), 1);
        return new DataView(bytes.buffer).getUint32(0x400, true);
    };
    const before = count();
    assert.ok(before > 0);
    assert.equal(fns.ClearEventLogA.handler([log, 0x200]), 0);
    assert.equal(errors.at(-1), 112);
    assert.equal(count(), before);
    files.write = ()=>{ throw Object.assign(new Error('full'), { code: 'DISK_FULL' }); };
    assert.equal(fns.BackupEventLogA.handler([log, 0x200]), 0);
    assert.equal(errors.at(-1), 112);
    assert.equal(closed, 2);
    assert.equal(removed, 2);
});
