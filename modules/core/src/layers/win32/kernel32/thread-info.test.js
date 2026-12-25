/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { THREAD_INFO, createThreadInfoFunctions } from './thread-info.js';
import { testProcessors } from '../kernel.fixture.js';
import { TEB } from './teb.js';

const STATUS_SUCCESS = 0;
const STATUS_INVALID_INFO_CLASS = 0xc0000003;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_HANDLE = 0xc0000008;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_NOACCESS = 998;
const CURRENT_THREAD = 0xfffffffe;
/** HRESULT_FROM_NT(STATUS_SUCCESS): the facility bit, on success too. */
const DONE = 0x10000000;
const THREAD_HANDLE = 0x40;
/** The same thread, opened with THREAD_QUERY_LIMITED_INFORMATION alone. */
const LIMITED_HANDLE = 0x44;
/** A thread of a child, by a handle with every right and by one with the limited right. */
const CHILD_HANDLE = 0x48;
const CHILD_LIMITED = 0x4c;

/** Guest memory from 0x1000 to 0x4000; anything else is unmapped. */
/**
 * @param {{ processors?: number, onChildThread?: import('./thread-info.js')
 *     .ThreadInfoHost['onChildThread'] }} [options]
 */
function setup({ processors: count = 4, onChildThread } = {}){
    const bytes = new Uint8Array(0x4000);
    const view = new DataView(bytes.buffer);
    const self = { id: 0x104, tebAddress: 0x3000, state: 'running', priority: 0 };
    const other = { id: 0x108, tebAddress: 0, state: 'ready', priority: 2 };
    view.setUint32(self.tebAddress + TEB.PROCESS_ID, 0x2a4, true);
    const threads = [self, other];
    /** @type {number[]} */
    const errors = [];
    let free = 0x2000;
    const kernel = {
        handles: {
            /** @param {number} handle */
            resolve: handle=>(handle === THREAD_HANDLE || handle === LIMITED_HANDLE ? other
                : null),
            /** @param {number} handle */
            access: handle=>(handle === LIMITED_HANDLE || handle === CHILD_LIMITED ? 0x800
                : null),
        },
        // The query needs a live peer, never a copy of the list.
        /** @param {string} mode */
        threads(mode){
            assert.equal(mode, 'walk');
            return threads.values();
        },
        clock: { virtualTime: ()=>0 },
        block: ()=>{},
    };
    // The caller runs on processor 1.
    const processors = testProcessors({ processors: ()=>count, threads: ()=>threads,
        currentThread: ()=>self,
        processorOf: (/** @type {any} */ thread)=>(thread === self ? 1 : 0) }, ()=>'parked');
    const fns = /** @type {Record<string, any>} */ (createThreadInfoFunctions({
        kernel,
        processors,
        // Nothing below 0x1000 is mapped.
        guest: guestOver(bytes, 4, [], 0x1000),
        currentThread: ()=>self,
        park: ()=>'parked',
        setLastError: code=>errors.push(code),
        allocate: size=>{
            const at = free;
            free += size;
            return at;
        },
        threadTimes: (handle, at)=>view.setUint32(at, 0x1234, true),
        onChildThread,
    }));
    const natives = fns.SetThreadDescription.natives;
    /** @param {number} at */
    const wide = at=>{
        let text = '';
        for (let unit = view.getUint16(at, true); unit !== 0; unit = view.getUint16(at, true))
        {
            text += String.fromCharCode(unit);
            at += 2;
        }
        return text;
    };
    /** @param {number} at @param {string} text */
    const putWide = (at, text)=>{
        [...text, '\0'].forEach((c, i)=>view.setUint16(at + i * 2, c.charCodeAt(0), true));
        return at;
    };
    return { fns, natives, view, self, other, threads, errors, processors, wide, putWide };
}

test('a thread of a child is asked where it runs, through the rights of the handle here', ()=>{
    /** @type {any[]} */
    const asked = [];
    const { natives } = setup({ onChildThread: (handle, call, rest, into)=>{
        if (handle !== CHILD_HANDLE && handle !== CHILD_LIMITED)
        {
            return null;
        }
        asked.push({ handle, call, rest, into });
        return Promise.resolve(STATUS_SUCCESS);
    } });
    const query = natives.NtQueryInformationThread.handler;
    assert.equal(typeof query([CHILD_HANDLE, THREAD_INFO.BASIC, 0x1000, 28, 0x1100])?.then,
        'function', 'answered once the child has');
    assert.deepEqual(asked.at(-1), { handle: CHILD_HANDLE, call: 'NtQueryInformationThread',
        rest: [THREAD_INFO.BASIC, { out: 28 }, 28, { out: 4 }],
        into: [null, 0x1000, null, 0x1100] });
    assert.equal(query([CHILD_LIMITED, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 1, 0]),
        0xc0000022, 'a class the handle may not read is refused here, the child not asked');
    assert.equal(asked.length, 1);
    assert.equal(query([0x99, THREAD_INFO.BASIC, 0x1000, 28, 0]), STATUS_INVALID_HANDLE);
});

test('ThreadBasicInformation names the thread, its process and its block', ()=>{
    const { natives, view, other } = setup();
    const query = natives.NtQueryInformationThread.handler;

    assert.equal(query([CURRENT_THREAD, THREAD_INFO.BASIC, 0x1000, 28, 0x1100]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 0x103, 'still running: STATUS_PENDING');
    assert.equal(view.getUint32(0x1004, true), 0x3000);
    assert.equal(view.getUint32(0x1008, true), 0x2a4);
    assert.equal(view.getUint32(0x100c, true), 0x104);
    assert.equal(view.getUint32(0x1010, true), 0xf, 'every processor');
    assert.equal(view.getUint32(0x1100, true), 28);

    Object.assign(other, { state: 'terminated', exitCode: 7 });
    assert.equal(query([THREAD_HANDLE, THREAD_INFO.BASIC, 0x1000, 28, 0]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 7);
    assert.equal(view.getInt32(0x1018, true), 2, 'the base priority is the relative one');

    assert.equal(query([CURRENT_THREAD, THREAD_INFO.BASIC, 0x1000, 27, 0]),
        STATUS_INFO_LENGTH_MISMATCH);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.BASIC, 0, 28, 0]), STATUS_ACCESS_VIOLATION);
    assert.equal(query([0x99, THREAD_INFO.BASIC, 0x1000, 28, 0]), STATUS_INVALID_HANDLE);
    assert.equal(query([CURRENT_THREAD, 2, 0x1000, 4, 0]), STATUS_INVALID_INFO_CLASS,
        'a class not answered is refused, not filled with nothing');
});

test('a thread query reads its TEB first and leaves a short destination untouched', ()=>{
    const { natives, view, self } = setup();
    const query = natives.NtQueryInformationThread.handler;
    const at = self.tebAddress + TEB.PROCESS_ID;
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.BASIC, at, 28, 0]), STATUS_SUCCESS);
    assert.equal(view.getUint32(at + 8, true), 0x2a4);
    view.setUint32(0x3ffc, 0x12345678, true);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.BASIC, 0x3ffc, 28, 0]),
        STATUS_ACCESS_VIOLATION);
    assert.equal(view.getUint32(0x3ffc, true), 0x12345678);
});

test('the small classes: times, last thread, priority boost', ()=>{
    const { natives, view, self, other } = setup();
    const query = natives.NtQueryInformationThread.handler;

    assert.equal(query([CURRENT_THREAD, THREAD_INFO.TIMES, 0x1000, 32, 0]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 0x1234, 'GetThreadTimes\' four FILETIMEs');

    assert.equal(query([CURRENT_THREAD, THREAD_INFO.AM_I_LAST_THREAD, 0x1000, 4, 0]),
        STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 0, 'another thread is alive');
    other.state = 'terminated';
    query([CURRENT_THREAD, THREAD_INFO.AM_I_LAST_THREAD, 0x1000, 4, 0]);
    assert.equal(view.getUint32(0x1000, true), 1);

    /** @type {any} */ (self).priorityBoostDisabled = true;
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.PRIORITY_BOOST, 0x1000, 4, 0]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 1);
});

test('ThreadAffinityMask takes every bit as every processor, and refuses one past them', ()=>{
    const { natives, view, self, processors } = setup();
    const set = natives.NtSetInformationThread.handler;

    view.setUint32(0x1000, 0xffffffff, true);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.AFFINITY_MASK, 0x1000, 4]), STATUS_SUCCESS);
    assert.equal(processors.threadMask(self), 0xf);
    view.setUint32(0x1000, 0x10, true);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.AFFINITY_MASK, 0x1000, 4]),
        STATUS_INVALID_PARAMETER);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.AFFINITY_MASK, 0x1000, 8]),
        STATUS_INFO_LENGTH_MISMATCH);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 4]),
        STATUS_INFO_LENGTH_MISMATCH);
    assert.equal(set([CURRENT_THREAD, 2, 0x1000, 4]), STATUS_INVALID_INFO_CLASS);
});

test('ThreadHideFromDebugger is a BOOLEAN that says whether the thread was hidden', ()=>{
    // Wine's ntdll test_dbg_hidden_thread_creation reads it before and after.
    const { natives, view, self } = setup();
    const query = natives.NtQueryInformationThread.handler;
    const set = natives.NtSetInformationThread.handler;

    view.setUint8(0x1000, 0xcc);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 1, 0]),
        STATUS_SUCCESS);
    assert.equal(view.getUint8(0x1000), 0, 'not hidden');
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.HIDE_FROM_DEBUGGER, 0, 0]), STATUS_SUCCESS);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 1, 0]),
        STATUS_SUCCESS);
    assert.equal(view.getUint8(0x1000), 1, 'hidden');
    assert.equal(/** @type {any} */ (self).hiddenFromDebugger, true);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 4, 0]),
        STATUS_INFO_LENGTH_MISMATCH, 'a BOOLEAN, one byte');
});

test('group affinity reads and sets the thread\'s mask, 0 handing it back to the process', ()=>{
    // Wine's kernel32 test_thread_processor. GetThreadGroupAffinity is
    // sync.js's, at either width; the native query is this one's.
    const { fns, natives, view, self, other, errors, processors } = setup();
    const query = natives.NtQueryInformationThread.handler;

    assert.equal(query([CURRENT_THREAD, THREAD_INFO.GROUP, 0x1000, 12, 0]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 0xf);
    assert.equal(view.getUint16(0x1004, true), 0, 'group 0');

    view.setUint32(0x1100, 0x6, true);
    assert.equal(fns.SetThreadGroupAffinity.handler([CURRENT_THREAD, 0x1100, 0x1200]), 1);
    assert.equal(view.getUint32(0x1200, true), 0xf, 'the previous one');
    assert.equal(processors.threadMask(self), 0x6);
    view.setUint32(0x1100, 0x1, true);
    assert.equal(fns.SetThreadGroupAffinity.handler([CURRENT_THREAD, 0x1100, 0x1200]), 'parked',
        'moved off its processor, it runs again on one of its new ones before it is answered');
    assert.equal(view.getUint32(0x1200, true), 0x6);

    // The process narrowed puts every thread on its mask.
    processors.setProcessMask(0x2);
    assert.equal(processors.threadMask(other), 0x2);
    view.setUint32(0x1100, 0, true);
    assert.equal(fns.SetThreadGroupAffinity.handler([CURRENT_THREAD, 0x1100, 0x1200]), 1);
    processors.setProcessMask(0xf);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.GROUP, 0x1000, 12, 0]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1000, true), 0xf, 'the process\'s mask, whatever it is now');

    view.setUint32(0x1100, 0xffffffff, true);
    assert.equal(fns.SetThreadGroupAffinity.handler([CURRENT_THREAD, 0x1100, 0]), 0,
        'no every-processor shorthand for a group');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    view.setUint32(0x1100, 1, true);
    view.setUint16(0x1104, 1, true);
    assert.equal(fns.SetThreadGroupAffinity.handler([CURRENT_THREAD, 0x1100, 0]), 0, 'group 1');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(fns.SetThreadGroupAffinity.handler([CURRENT_THREAD, 0, 0]), 0);
    assert.equal(errors.at(-1), ERROR_NOACCESS);
    assert.equal(natives.NtSetInformationThread.handler([CURRENT_THREAD, THREAD_INFO.GROUP, 0, 12]),
        STATUS_ACCESS_VIOLATION);
});

test('a thread description is set and read through either spelling', ()=>{
    // Wine's kernel32 test_thread_description.
    const { fns, natives, view, wide, putWide } = setup();
    const query = natives.NtQueryInformationThread.handler;
    const set = natives.NtSetInformationThread.handler;
    const description = ()=>{
        assert.equal(fns.GetThreadDescription.handler([CURRENT_THREAD, 0x1f00]), DONE);
        return wide(view.getUint32(0x1f00, true));
    };

    assert.equal(description(), '', 'none is the empty one');
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.NAME, 0, 0, 0x1100]), STATUS_BUFFER_TOO_SMALL);
    assert.equal(view.getUint32(0x1100, true), 8);
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.NAME, 0x1200, 8, 0x1100]), STATUS_SUCCESS);
    assert.equal(view.getUint16(0x1200, true), 0);
    assert.equal(view.getUint32(0x1204, true), 0x1208, 'the buffer is just past the structure');

    const named = putWide(0x1300, 'thread_desc');
    assert.equal(fns.SetThreadDescription.handler([CURRENT_THREAD, named]), DONE);
    assert.equal(description(), 'thread_desc');
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.NAME, 0x1200, 128, 0x1100]), STATUS_SUCCESS);
    assert.equal(view.getUint32(0x1100, true), 8 + 22);
    assert.equal(view.getUint16(0x1200, true), 22);
    assert.equal(view.getUint16(0x1202, true), 22);
    assert.equal(wide(0x1208), 'thread_desc');
    assert.equal(query([CURRENT_THREAD, THREAD_INFO.NAME, 0x1200, 8 + 20, 0x1100]),
        STATUS_BUFFER_TOO_SMALL, 'a partial answer is no answer');

    // A UNICODE_STRING counts its own length; nothing has to end it.
    view.setUint16(0x1400, 8, true);
    view.setUint16(0x1402, 8, true);
    view.setUint32(0x1404, putWide(0x1408, 'descXYZ'), true);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.NAME, 0x1400, 8]), STATUS_SUCCESS);
    assert.equal(description(), 'desc');
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.NAME, 0x1400, 7]), STATUS_INFO_LENGTH_MISMATCH);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.NAME, 0, 8]), STATUS_ACCESS_VIOLATION);
    view.setUint32(0x1404, 0, true);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.NAME, 0x1400, 8]), STATUS_ACCESS_VIOLATION);

    assert.equal(fns.SetThreadDescription.handler([CURRENT_THREAD, 0]), DONE, 'NULL empties it');
    assert.equal(description(), '');
    view.setUint32(0x1400, 0, true);
    view.setUint32(0x1404, 0, true);
    assert.equal(set([CURRENT_THREAD, THREAD_INFO.NAME, 0x1400, 8]), STATUS_SUCCESS,
        'so does an empty string with no buffer');

    assert.equal(fns.SetThreadDescription.handler([0x99, 0]),
        (STATUS_INVALID_HANDLE | 0x10000000) >>> 0,
        'HRESULT_FROM_NT');
    assert.equal(fns.SetThreadDescription.handler([THREAD_HANDLE, putWide(0x1300, 'other')]), DONE);
    assert.equal(fns.GetThreadDescription.handler([THREAD_HANDLE, 0x1f00]), DONE);
    assert.equal(wide(view.getUint32(0x1f00, true)), 'other', 'each thread has its own');
});

test('SetThreadStackGuarantee keeps whole pages in the thread block, only grows, answers the'
    + ' one it had, and refuses one the stack cannot hold', ()=>{
    const { fns, view, errors } = setup();
    const TEB_AT = 0x3000;
    view.setUint32(TEB_AT + TEB.STACK_BASE, 0x00130000, true);
    view.setUint32(TEB_AT + TEB.DEALLOCATION_STACK, 0x00030000, true);
    const SIZE = 0x1800;
    /** @param {number} asked */
    const guarantee = asked=>{
        view.setUint32(SIZE, asked, true);
        const done = fns.SetThreadStackGuarantee.handler([SIZE]);
        return [done, view.getUint32(SIZE, true),
            view.getUint32(TEB_AT + TEB.GUARANTEED_STACK_BYTES, true)];
    };
    // Wine's thread test, in the order it asks.
    assert.deepEqual(guarantee(0), [1, 0, 0]);
    assert.deepEqual(guarantee(0xdeadbef), [0, 0, 0]);
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER]);
    assert.deepEqual(guarantee(200), [1, 0, 4096]);
    assert.deepEqual(guarantee(5000), [1, 4096, 8192]);
    assert.deepEqual(guarantee(2000), [1, 8192, 8192]);
    assert.deepEqual(guarantee(10000), [1, 8192, 12288]);
    assert.deepEqual(guarantee(12288), [1, 12288, 12288]);
});

test('a handle with the limited query right reads only the classes anyone may read', ()=>{
    // Wine's kernel32 test_thread_info: every other class is
    // STATUS_ACCESS_DENIED through such a handle.
    const { natives } = setup();
    const query = natives.NtQueryInformationThread.handler;
    assert.equal(query([LIMITED_HANDLE, THREAD_INFO.BASIC, 0x1000, 28, 0]), STATUS_SUCCESS);
    assert.equal(query([LIMITED_HANDLE, THREAD_INFO.PRIORITY_BOOST, 0x1000, 4, 0]),
        STATUS_SUCCESS);
    assert.equal(query([LIMITED_HANDLE, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 1, 0]),
        0xc0000022, 'STATUS_ACCESS_DENIED');
    assert.equal(query([LIMITED_HANDLE, THREAD_INFO.GROUP, 0x1000, 12, 0]), 0xc0000022);
    assert.equal(query([THREAD_HANDLE, THREAD_INFO.HIDE_FROM_DEBUGGER, 0x1000, 1, 0]),
        STATUS_SUCCESS, 'every right');
});
