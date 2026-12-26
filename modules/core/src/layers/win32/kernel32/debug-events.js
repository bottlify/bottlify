/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The debugger's side of debugging a child: the events a child started with
 * DEBUG_PROCESS or DEBUG_ONLY_THIS_PROCESS reports, each stopping the thread
 * that reported it until the debugger continues it, as Windows' debug object
 * does between a debuggee and its debugger.
 *
 * The child reports an event as values (`DebugReport`) through the way its
 * parent hears from it wherever it runs - on this thread, or in a worker of
 * its own - and waits for the answer: the status ContinueDebugEvent gave.
 * Here each debuggee has a queue and the debug object it reports to. A wait
 * through a debug object - NtWaitForDebugEvent, DbgUiWaitStateChange on the
 * calling thread's, WaitForDebugEvent through it - takes the first event of
 * one of that object's debuggees with none outstanding, as the state change
 * Windows' kernel hands out (DBGUI_WAIT_STATE_CHANGE, with handles opened in
 * this process); WaitForDebugEvent writes it as DEBUG_EVENT through the one
 * conversion DbgUiConvertStateChangeStructure makes. A continue through the
 * same object (NtDebugContinue, DbgUiContinue, ContinueDebugEvent) answers
 * it. A debuggee's exit is reported here when its parent hears of it, and
 * needs no answer.
 */

import { bufferPort, verifyGuestRange } from '../../../system/port.js';
import { read, struct, union, write as writeField } from '../../../system/layout.js';
import { DEBUG_ATTACH, DEBUG_BREAK, askChild, childThread } from './cross-process.js';
import { untagged } from './handle-tags.js';
import { dueInMs } from './due-time.js';
import { wholeAddress } from '../common/pointers.js';
import { dueAfter } from '../../../system/guest-time.js';

/** dwDebugEventCode (winbase.h). */
export const DEBUG_EVENT = /** @type {const} */ ({
    EXCEPTION: 1,
    CREATE_THREAD: 2,
    CREATE_PROCESS: 3,
    EXIT_THREAD: 4,
    EXIT_PROCESS: 5,
    LOAD_DLL: 6,
    UNLOAD_DLL: 7,
    OUTPUT_DEBUG_STRING: 8,
});

/** ContinueDebugEvent's statuses (winnt.h's DBG_*). */
export const DBG_CONTINUE = 0x00010002;
export const DBG_EXCEPTION_NOT_HANDLED = 0x80010001;
const DBG_REPLY_LATER = 0x40010001;
const CONTINUE_STATUSES = new Set([DBG_CONTINUE, 0x00010001, DBG_EXCEPTION_NOT_HANDLED,
    0x40010003, 0x40010004]);

const EXCEPTION_MAXIMUM_PARAMETERS = 15;
/** EXCEPTION_RECORD (winnt.h). */
const EXCEPTION_RECORD = struct([['exceptionCode', 'u32'], ['exceptionFlags', 'u32'],
    ['exceptionRecord', 'ptr'], ['exceptionAddress', 'ptr'], ['numberParameters', 'u32'],
    ['parameters', 'ptr', EXCEPTION_MAXIMUM_PARAMETERS]]);

/**
 * DEBUG_EVENT (minwinbase.h) and DBGUI_WAIT_STATE_CHANGE (ntdbg.h), a field
 * that says the same in both under one name: the conversion between them is
 * the names they share.
 */
const DEBUG_EVENT_LAYOUT = struct([['code', 'u32'], ['processId', 'u32'], ['threadId', 'u32'],
    [null, union([
        [[null, EXCEPTION_RECORD], ['firstChance', 'u32']],
        [['threadHandle', 'handle'], ['threadLocalBase', 'ptr'], ['threadStart', 'ptr']],
        [['imageFile', 'handle'], ['processHandle', 'handle'], ['mainHandle', 'handle'],
            ['imageBase', 'ptr'], ['imageDebugOffset', 'u32'], ['imageDebugSize', 'u32'],
            ['mainLocalBase', 'ptr'], ['mainStart', 'ptr'], ['imageName', 'ptr'],
            ['imageUnicode', 'u16']],
        [['exitCode', 'u32']],
        [['libraryFile', 'handle'], ['libraryBase', 'ptr'], ['libraryDebugOffset', 'u32'],
            ['libraryDebugSize', 'u32'], ['libraryName', 'ptr'], ['libraryUnicode', 'u16']],
        [['unloaded', 'ptr']],
        [['string', 'ptr'], ['stringUnicode', 'u16'], ['stringLength', 'u16']],
    ])]]);
const STATE_CHANGE_LAYOUT = struct([['code', 'u32'],
    ['processId', 'handle'], ['threadId', 'handle'],
    [null, union([
        [[null, EXCEPTION_RECORD], ['firstChance', 'u32']],
        [['threadHandle', 'handle'], ['threadKey', 'u32'], ['threadStart', 'ptr']],
        [['processHandle', 'handle'], ['mainHandle', 'handle'], ['imageKey', 'u32'],
            ['imageFile', 'handle'], ['imageBase', 'ptr'], ['imageDebugOffset', 'u32'],
            ['imageDebugSize', 'u32'], ['mainKey', 'u32'], ['mainStart', 'ptr']],
        [['exitCode', 'u32']],
        [['libraryFile', 'handle'], ['libraryBase', 'ptr'], ['libraryDebugOffset', 'u32'],
            ['libraryDebugSize', 'u32'], ['libraryName', 'ptr']],
        [['unloaded', 'ptr']],
    ])]]);
/** CLIENT_ID (ntdef.h). */
const CLIENT_ID = struct([['process', 'handle'], ['thread', 'handle']]);

/** DBG_STATE (ntdbg.h). */
const DBG_STATE = /** @type {const} */ ({
    CREATE_THREAD: 2,
    CREATE_PROCESS: 3,
    EXIT_THREAD: 4,
    EXIT_PROCESS: 5,
    EXCEPTION: 6,
    BREAKPOINT: 7,
    SINGLE_STEP: 8,
    LOAD_DLL: 9,
    UNLOAD_DLL: 10,
});
const STATUS_BREAKPOINT = 0x80000003;
const STATUS_SINGLE_STEP = 0x80000004;
/** The exceptions OutputDebugString raises, which the conversion makes its event. */
const DBG_PRINTEXCEPTION_C = 0x40010006;
const DBG_PRINTEXCEPTION_WIDE_C = 0x4001000a;
const STATUS_TIMEOUT = 0x102;
const STATUS_UNSUCCESSFUL = 0xc0000001;

const INFINITE = 0xffffffff;
/** GetCurrentProcess()'s pseudo-handle. */
const OWN_PROCESS = 0xffffffff;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_SEM_TIMEOUT = 121;
const STATUS_SUCCESS = 0;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_HANDLE = 0xc0000008;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_ACCESS_DENIED = 0xc0000022;
/** NtRemoveProcessDebug's answer for a process its debug object does not debug. */
const STATUS_PORT_NOT_SET = 0xc0000353;
/** NtCreateDebugObject's one flag, and its information class. */
const DEBUG_KILL_ON_CLOSE = 1;
const DEBUG_OBJECT_KILL_PROCESS_ON_EXIT_INFORMATION = 1;
/** The code a debuggee ends with when its debugger ends and takes it along. */
const STATUS_DEBUGGER_INACTIVE = 0xc0000354;

/**
 * An event as a debuggee reports it: values only, since it may come from
 * another thread. `exception` for EXCEPTION, `base` for a library's, `start`
 * for a thread's or the process's first address, `string` for
 * OUTPUT_DEBUG_STRING (the debuggee's address, its length in characters, and
 * whether it is UTF-16), `exitCode` for EXIT_THREAD.
 *
 * @typedef {{ code: number, threadId: number,
 *     exception?: { code: number, flags: number, address: number,
 *         parameters: (number | bigint)[],
 *         firstChance: boolean },
 *     base?: number, start?: number, exitCode?: number,
 *     string?: { address: number, length: number, unicode: boolean } }} DebugReport
 */

/**
 * The record of a debuggee its debugger keeps: what it reported and was not
 * yet taken, and the one taken and not yet continued.
 *
 * @typedef {{ events: { report: DebugReport, answer: (status: number) => void }[],
 *     current: { report: DebugReport, answer: (status: number) => void } | null,
 *     onlyThis: boolean, object: DebugObject }} Debuggee
 */

/**
 * A debug object, what Windows' kernel keeps between a debugger and its
 * debuggees: whether they end when the last handle to it closes
 * (DEBUG_KILL_ON_CLOSE) or are let go. A thread debugs through the one its
 * thread block names (DbgUiGetThreadDebugObject), made when it first
 * debugs (DbgUiConnectToDbg).
 *
 * @typedef {{ killOnClose: boolean }} DebugObject
 */

/**
 * A debuggee's record for a child started with these CreateProcess flags;
 * null when it is not debugged.
 *
 * @param {number} flags
 * @param {() => DebugObject} [objectOf]  The caller's debug object, made if it
 *        has none: asked only for a child that is debugged.
 * @returns {Debuggee | null}
 */
export function debuggeeFor(flags, objectOf = ()=>({ killOnClose: true })){
    const DEBUG_PROCESS = 0x1;
    const DEBUG_ONLY_THIS_PROCESS = 0x2;
    if ((flags & (DEBUG_PROCESS | DEBUG_ONLY_THIS_PROCESS)) === 0)
    {
        return null;
    }
    return { events: [], current: null, onlyThis: (flags & DEBUG_PROCESS) === 0,
        object: objectOf() };
}

/**
 * What a process a debugger attaches to tells it at once, as Windows' kernel
 * makes it up for a process already running: its creation on its first
 * thread, ntdll, a creation for each of its other threads, then each library
 * it has loaded (DebugActiveProcess, `debugger.c`'s process_attach_events).
 *
 * @param {{ mainThreadId: number, image: { base: number, start: number },
 *     ntdll: number, libraries: number[], threads: number[] }} process
 *     `libraries` the bases of the rest, `threads` the ids of the others
 * @returns {DebugReport[]}
 */
export function attachEvents({ mainThreadId, image, ntdll, libraries, threads }){
    const threadId = wholeAddress(mainThreadId);
    return [
        { code: DEBUG_EVENT.CREATE_PROCESS, threadId, base: image.base, start: image.start },
        ...ntdll ? [{ code: DEBUG_EVENT.LOAD_DLL, threadId, base: ntdll }] : [],
        ...threads.filter(id=>(id >>> 0) !== threadId).map(id=>(
            { code: DEBUG_EVENT.CREATE_THREAD, threadId: id >>> 0 })),
        ...libraries.filter(base=>base !== ntdll && base !== image.base).map(base=>(
            { code: DEBUG_EVENT.LOAD_DLL, threadId, base })),
    ];
}

/**
 * A CONTEXT's groups by flag at each width, as the byte ranges each fills, by
 * address: `flags` where its ContextFlags lie. Copying a group is copying its
 * ranges: what a debugger's SetThreadContext on a thread stopped at an
 * exception does to the context the thread goes on from. The 64-bit ones are
 * what an exception's context holds (`seh64.js`).
 */
const CONTEXT_GROUPS = /** @type {const} */ ({
    4: { flags: 0, ranges: [
        [0x10010, 0x04, 0x1c], // CONTEXT_DEBUG_REGISTERS
        [0x10008, 0x1c, 0x8c], // CONTEXT_FLOATING_POINT
        [0x10004, 0x8c, 0x9c], // CONTEXT_SEGMENTS
        [0x10002, 0x9c, 0xb4], // CONTEXT_INTEGER
        [0x10001, 0xb4, 0xcc], // CONTEXT_CONTROL
        [0x10020, 0xcc, 0x2cc], // CONTEXT_EXTENDED_REGISTERS
    ] },
    8: { flags: 0x30, ranges: [
        [0x100008, 0x34, 0x38], // CONTEXT_FLOATING_POINT: MxCsr
        [0x100001, 0x44, 0x48], // CONTEXT_CONTROL: EFlags
        [0x100002, 0x78, 0x98], // CONTEXT_INTEGER: Rax to Rbx
        [0x100001, 0x98, 0xa0], // CONTEXT_CONTROL: Rsp
        [0x100002, 0xa0, 0xf8], // CONTEXT_INTEGER: Rbp to R15
        [0x100001, 0xf8, 0x100], // CONTEXT_CONTROL: Rip
        [0x100008, 0x1a0, 0x2a0], // CONTEXT_FLOATING_POINT: Xmm0 to Xmm15
    ] },
});

/**
 * Copies the groups `given`'s flags name from one CONTEXT of the process's
 * width to another, the rest of `into` left as it was.
 *
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} into @param {number} given
 * @param {number} [request]  Get takes the flags from the caller's destination.
 */
export function mergeContextGroups(guest, into, given, request = given){
    const { flags: flagsAt, ranges } = CONTEXT_GROUPS[guest.pointerSize === 8 ? 8 : 4];
    const count = ranges.length;
    const size = ranges[count - 1][2];
    verifyGuestRange(guest, given, size);
    verifyGuestRange(guest, into, size);
    verifyGuestRange(guest, into, size, 'write');
    const flags = guest.u32(request + flagsAt);
    // Move in address order for overlap, including overlap between different groups.
    for (let index = 0; index < count; index++)
    {
        const [group, from, to] = ranges[into > given ? count - 1 - index : index];
        if ((flags & group) === group)
        {
            guest.copy(into + from, given + from, to - from, true);
        }
    }
}

/** The fields each state change's event has of it, by the state. */
const CONVERTED = /** @type {Record<number, { code: number, fields: string[] }>} */ ({
    [DBG_STATE.CREATE_THREAD]: { code: DEBUG_EVENT.CREATE_THREAD,
        fields: ['threadHandle', 'threadStart'] },
    [DBG_STATE.CREATE_PROCESS]: { code: DEBUG_EVENT.CREATE_PROCESS,
        fields: ['imageFile', 'processHandle', 'mainHandle', 'imageBase', 'imageDebugOffset',
            'imageDebugSize', 'mainStart'] },
    [DBG_STATE.EXIT_THREAD]: { code: DEBUG_EVENT.EXIT_THREAD, fields: ['exitCode'] },
    [DBG_STATE.EXIT_PROCESS]: { code: DEBUG_EVENT.EXIT_PROCESS, fields: ['exitCode'] },
    [DBG_STATE.LOAD_DLL]: { code: DEBUG_EVENT.LOAD_DLL,
        fields: ['libraryFile', 'libraryBase', 'libraryDebugOffset', 'libraryDebugSize',
            'libraryName'] },
    [DBG_STATE.UNLOAD_DLL]: { code: DEBUG_EVENT.UNLOAD_DLL, fields: ['unloaded'] },
});
const EXCEPTION_STATES = new Set(/** @type {number[]} */ ([DBG_STATE.EXCEPTION,
    DBG_STATE.BREAKPOINT, DBG_STATE.SINGLE_STEP]));

/**
 * The DBGUI_WAIT_STATE_CHANGE at `at` as the DEBUG_EVENT it stands for
 * (DbgUiConvertStateChangeStructure), null where it is none: the exception
 * OutputDebugString raises is its event, a breakpoint and a step exceptions.
 *
 * @param {import('../../../system/port.js').Port} states
 * @param {number} at @param {number} width
 * @returns {Uint8Array | null}
 */
function convertStateChange(states, at, width){
    const from = STATE_CHANGE_LAYOUT.at(width);
    const to = DEBUG_EVENT_LAYOUT.at(width);
    const event = new Uint8Array(to.SIZE);
    const events = bufferPort(event, width === 8 ? 8 : 4);
    /** @param {string} name */
    const got = name=>read(states, at, from, name);
    /** @param {string} name @param {number | bigint} value */
    const put = (name, value)=>writeField(events, 0, to, name, value);
    put('processId', got('processId'));
    put('threadId', got('threadId'));
    const kind = Number(got('code'));
    if (EXCEPTION_STATES.has(kind))
    {
        const code = got('exceptionCode');
        if (code === DBG_PRINTEXCEPTION_C || code === DBG_PRINTEXCEPTION_WIDE_C)
        {
            put('code', DEBUG_EVENT.OUTPUT_DEBUG_STRING);
            const [length, string] = [0, 1].map(index=>
                states.ptr(at + from.parameters + index * width));
            put('string', string);
            put('stringUnicode', code === DBG_PRINTEXCEPTION_WIDE_C ? 1 : 0);
            put('stringLength', Math.min(length, 0xffff));
            return event;
        }
        put('code', DEBUG_EVENT.EXCEPTION);
        for (let offset = 0; offset < EXCEPTION_RECORD.sizeOf(width); offset += 4)
        {
            events.set32(to.exceptionCode + offset, states.u32(at + from.exceptionCode + offset));
        }
        put('firstChance', got('firstChance'));
        return event;
    }
    const converted = CONVERTED[kind];
    if (!converted)
    {
        return null;
    }
    put('code', converted.code);
    for (const name of converted.fields)
    {
        put(name, got(name));
    }
    return event;
}

/**
 * @typedef {Object} DebuggerHost
 * @property {any} kernel
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} [setLastError]
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 * @property {() => any} currentThread
 * @property {(thread: any) => Promise<number> | number} park
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ major: number, build: number }} [windows]
 * @property {number} [processId]  This process's id.
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 *           A call made in a child, where the debugger reaches it.
 * @property {() => boolean} [debugged]  Whether a debugger hears this process now.
 * @property {() => number} [breakIn]  This process breaks into its own debugger:
 *           a thread of its own runs DbgBreakPoint.
 * @property {(child: any, code: number) => boolean} [terminateChild]  Ends a child
 *           where it runs, as TerminateProcess does.
 * @property {{ get: () => number, set: (handle: number) => void }} [threadDebugObject]
 *           The debug object handle the calling thread's block keeps.
 */

/**
 * @param {DebuggerHost} host
 */
export function createDebuggerFunctions(host){
    const { guest } = host;
    const { kernel } = host;
    const STATE_CHANGE = STATE_CHANGE_LAYOUT.at(guest.pointerSize);
    const CLIENT = CLIENT_ID.at(guest.pointerSize);
    /**
     * The threads waiting on a debug object, in the order they came, each with
     * how its event is written and what it wakes with; `win32` for
     * WaitForDebugEvent, which says a time-out as ERROR_SEM_TIMEOUT.
     *
     * @type {Map<any, { object: DebugObject,
     *     write: (state: Uint8Array) => void, woken: number, win32: boolean }>}
     */
    const waiting = new Map();

    // A wait that ran out of time hears nothing more: WaitForDebugEvent says
    // ERROR_SEM_TIMEOUT, the native wait answers STATUS_TIMEOUT.
    kernel.onTimeout((/** @type {any} */ thread)=>{
        const gone = waiting.get(thread);
        waiting.delete(thread);
        if (gone?.win32)
        {
            host.setLastErrorFor?.(thread, ERROR_SEM_TIMEOUT);
        }
    }, waiting);

    /** @param {number} id @returns {any} the child of that id the kernel knows */
    const processOf = id=>kernel.processes.all().find(
        (/** @type {any} */ made)=>(made.id >>> 0) === (id >>> 0)) ?? null;

    /**
     * A call made in a child, answered on the calling thread; null where the
     * child cannot be asked.
     *
     * @param {any} child @param {string} call
     */
    const ask = (child, call)=>(host.setLastErrorFor ? askChild({ askChild: host.askChild,
        guest, currentThread: host.currentThread,
        setLastErrorFor: host.setLastErrorFor }, child, { call, args: [] }, []) : null);

    /** @returns {any[]} */
    const debuggees = ()=>kernel.processes.all().filter(
        (/** @type {any} */ child)=>child.debugged);

    /**
     * The debug object a handle names; null for none.
     *
     * @param {number} handle @returns {DebugObject | null}
     */
    const objectOf = handle=>{
        const plain = untagged(handle >>> 0);
        return plain !== 0 && kernel.handles.typeOf(plain) === 'debug-object'
            ? kernel.handles.resolve(plain) : null;
    };

    /** @returns {DebugObject | null} the calling thread's */
    const threadObject = ()=>objectOf(host.threadDebugObject?.get() ?? 0);

    /**
     * The calling thread's debug object, made - set to end its debuggees with
     * it - when it has none (DbgUiConnectToDbg).
     *
     * @returns {DebugObject}
     */
    const connect = ()=>{
        const held = threadObject();
        if (held)
        {
            return held;
        }
        /** @type {DebugObject} */
        const made = { killOnClose: true };
        host.threadDebugObject?.set(kernel.handles.open('debug-object', made));
        return made;
    };

    /**
     * A debuggee is let go, what it reported continued: ended with
     * STATUS_DEBUGGER_INACTIVE when `end` says so - its debugger gone and its
     * debug object set to end it - else going on, as DebugActiveProcessStop
     * lets one go.
     *
     * @param {any} child @param {boolean} end
     */
    const release = (child, end)=>{
        const { current, events } = child.debugged;
        child.debugged = null;
        for (const each of [...current ? [current] : [], ...events])
        {
            each.answer(DBG_CONTINUE);
        }
        if (end && !host.terminateChild?.(child, STATUS_DEBUGGER_INACTIVE))
        {
            host.divergence?.('debug object',
                `debuggee ${child.id} could not be ended with its debugger, and goes on`);
        }
    };

    /** @param {any} child */
    const debuggerGone = child=>release(child, child.debugged.object.killOnClose);

    /**
     * Attaches a running child to a debug object (DebugActiveProcess,
     * NtDebugActiveProcess): it is debugged from now, tells at once what it
     * already is (`attachEvents`) and breaks in on a thread of its own. Only
     * a child the debugger hears can be attached to - one run beside it.
     *
     * @param {any} child @param {DebugObject} object
     * @returns {Promise<number> | number} 1, or 0 with ERROR_ACCESS_DENIED set
     */
    const attach = (child, object)=>{
        if (child.debugged || kernel.processes.finished(child))
        {
            host.setLastError?.(ERROR_ACCESS_DENIED);
            return 0;
        }
        child.debugged = { events: [], current: null, onlyThis: true, object };
        const asked = ask(child, DEBUG_ATTACH);
        if (asked === null)
        {
            child.debugged = null;
            host.setLastError?.(ERROR_ACCESS_DENIED);
            return 0;
        }
        return asked.then(result=>{
            if (result === 0)
            {
                child.debugged = null;
                return result;
            }
            // Attached, its NoDebugInherit is set, and stays so after a
            // detach (ProcessDebugFlags).
            child.noDebugInherit = true;
            return result;
        });
    };

    /** @param {Promise<number> | number} attached @returns {Promise<number>} */
    const attachStatus = attached=>Promise.resolve(attached).then(result=>(result === 0
        ? STATUS_ACCESS_DENIED : STATUS_SUCCESS));

    /** @param {number} handle @returns {any} the process a handle names, or null */
    const processHandle = handle=>{
        const plain = untagged(handle >>> 0);
        return kernel.handles.typeOf(plain) === 'process' ? kernel.handles.resolve(plain) : null;
    };

    /**
     * The handle a thread of a debuggee is handed to its debugger by.
     *
     * @param {any} child @param {number} threadId
     */
    const threadHandle = (child, threadId)=>
        kernel.handles.open('process-thread', childThread(child, threadId));

    /**
     * A debuggee's event as the state change a wait through its debug object
     * hands out (DBGUI_WAIT_STATE_CHANGE), opening here the handles it
     * carries. OutputDebugString's string is the exception it raises.
     *
     * @param {any} child @param {DebugReport} report
     * @returns {Uint8Array}
     */
    const stateChangeOf = (child, report)=>{
        const bytes = new Uint8Array(STATE_CHANGE.SIZE);
        const port = bufferPort(bytes, guest.pointerSize);
        /** @param {string} name @param {number | bigint} value */
        const put = (name, value)=>writeField(port, 0, STATE_CHANGE, name, value);
        /** @param {(number | bigint)[]} parameters */
        const putParameters = parameters=>{
            put('numberParameters', parameters.length);
            parameters.forEach((value, index)=>{
                const at = STATE_CHANGE.parameters + index * guest.pointerSize;
                if (typeof value === 'bigint')
                {
                    port.set64(at, value);
                }
                else
                {
                    port.setPtr(at, value);
                }
            });
        };
        put('processId', child.id >>> 0);
        put('threadId', report.threadId >>> 0);
        switch (report.code)
        {
            case DEBUG_EVENT.EXCEPTION: {
                const exception = /** @type {NonNullable<DebugReport['exception']>} */ (
                    report.exception);
                const code = exception.code >>> 0;
                put('code', code === STATUS_BREAKPOINT ? DBG_STATE.BREAKPOINT
                    : code === STATUS_SINGLE_STEP ? DBG_STATE.SINGLE_STEP : DBG_STATE.EXCEPTION);
                put('exceptionCode', code);
                put('exceptionFlags', exception.flags);
                put('exceptionAddress', exception.address);
                putParameters(exception.parameters.slice(0, EXCEPTION_MAXIMUM_PARAMETERS));
                put('firstChance', exception.firstChance ? 1 : 0);
                break;
            }
            case DEBUG_EVENT.OUTPUT_DEBUG_STRING:
                put('code', DBG_STATE.EXCEPTION);
                put('exceptionCode', report.string?.unicode ? DBG_PRINTEXCEPTION_WIDE_C
                    : DBG_PRINTEXCEPTION_C);
                putParameters([report.string?.length ?? 0, report.string?.address ?? 0]);
                put('firstChance', 1);
                break;
            case DEBUG_EVENT.CREATE_THREAD:
                put('code', DBG_STATE.CREATE_THREAD);
                put('threadHandle', threadHandle(child, report.threadId));
                put('threadStart', report.start ?? 0);
                break;
            case DEBUG_EVENT.CREATE_PROCESS:
                // No file is handed over (FileHandle NULL, which the
                // structure allows); the process and thread are handles of
                // the debugger's own.
                put('code', DBG_STATE.CREATE_PROCESS);
                put('processHandle', kernel.handles.open('process', child));
                put('mainHandle', threadHandle(child, report.threadId));
                put('imageBase', report.base ?? 0);
                put('mainStart', report.start ?? 0);
                break;
            case DEBUG_EVENT.EXIT_THREAD:
            case DEBUG_EVENT.EXIT_PROCESS:
                put('code', report.code === DEBUG_EVENT.EXIT_THREAD ? DBG_STATE.EXIT_THREAD
                    : DBG_STATE.EXIT_PROCESS);
                put('exitCode', report.exitCode ?? 0);
                break;
            case DEBUG_EVENT.LOAD_DLL:
                put('code', DBG_STATE.LOAD_DLL);
                put('libraryBase', report.base ?? 0);
                break;
            case DEBUG_EVENT.UNLOAD_DLL:
                put('code', DBG_STATE.UNLOAD_DLL);
                put('unloaded', report.base ?? 0);
                break;
            default:
                break;
        }
        return bytes;
    };

    /**
     * The first event of one of a debug object's debuggees with none
     * outstanding, made its outstanding one, as its state change; null when
     * there is none to take.
     *
     * @param {DebugObject} object
     */
    const take = object=>{
        for (const child of debuggees())
        {
            const { debugged } = child;
            if (debugged.object === object && debugged.current === null
                && debugged.events.length > 0)
            {
                debugged.current = debugged.events.shift();
                return stateChangeOf(child, debugged.current.report);
            }
        }
        return null;
    };

    /** Hands the events there are to the threads waiting for one. */
    const serve = ()=>{
        for (const [thread, waiter] of waiting)
        {
            const state = take(waiter.object);
            if (state)
            {
                waiting.delete(thread);
                waiter.write(state);
                kernel.wake(thread, waiter.woken);
            }
        }
    };

    /**
     * Waits through a debug object for its next event, written by `write`:
     * at once when there is one, else for as long as `timeout` (milliseconds,
     * INFINITE for ever) allows.
     *
     * @param {DebugObject} object @param {number} timeout
     * @param {(state: Uint8Array) => void} write
     * @param {{ woken: number, expired: number, win32: boolean }} answers
     *        what the wait answers with an event and without one
     * @returns {number | Promise<number>}
     */
    const waitOn = (object, timeout, write, { woken, expired, win32 })=>{
        const state = take(object);
        if (state)
        {
            write(state);
            return woken;
        }
        if (timeout === 0)
        {
            if (win32)
            {
                host.setLastError?.(ERROR_SEM_TIMEOUT);
            }
            return expired;
        }
        const thread = host.currentThread();
        waiting.set(thread, { object, write, woken, win32 });
        kernel.block(thread, 'debug event', timeout === INFINITE ? undefined
            : { deadline: dueAfter(kernel.timeNow(), timeout), result: expired });
        return host.park(thread);
    };

    /**
     * Continues the outstanding event of a debuggee of `object` that this
     * process and thread reported, with `status`; false when there is none.
     *
     * @param {DebugObject} object @param {number} processId @param {number} threadId
     * @param {number} status
     */
    const continueEvent = (object, processId, threadId, status)=>{
        const child = debuggees().find(each=>each.debugged.object === object
            && (each.id >>> 0) === (processId >>> 0)
            && each.debugged.current?.report.threadId === (threadId >>> 0));
        if (!child)
        {
            return false;
        }
        const { answer } = child.debugged.current;
        child.debugged.current = null;
        answer(status);
        serve();
        return true;
    };

    /**
     * A native timeout (a LARGE_INTEGER, NULL for none) in milliseconds.
     *
     * @param {number} pointer
     */
    const timeoutAt = pointer=>((pointer >>> 0) === 0 ? INFINITE
        : Math.min(Math.ceil(dueInMs(guest.i64(wholeAddress(pointer)),
            kernel.clock.wallClock())), INFINITE - 1));

    /**
     * NtWaitForDebugEvent's wait, on a debug object: STATUS_SUCCESS with the
     * state change written, STATUS_TIMEOUT when none came in time. An
     * alertable wait waits as one that is not, which is said.
     *
     * @param {DebugObject} object @param {number} alertable @param {number} timeout
     * @param {number} out
     */
    const nativeWait = (object, alertable, timeout, out)=>{
        if ((alertable & 0xff) !== 0)
        {
            host.divergence?.('NtWaitForDebugEvent', 'an alertable wait is not ended by an APC');
        }
        return waitOn(object, timeoutAt(timeout), state=>guest.setBytes(wholeAddress(out), state),
            { woken: STATUS_SUCCESS, expired: STATUS_TIMEOUT, win32: false });
    };

    /**
     * NtDebugContinue's continue, through a debug object, of the event the
     * CLIENT_ID at `client` names.
     *
     * @param {DebugObject} object @param {number} client @param {number} status
     */
    const nativeContinue = (object, client, status)=>{
        if (!CONTINUE_STATUSES.has(status >>> 0) || (client >>> 0) === 0)
        {
            return STATUS_INVALID_PARAMETER;
        }
        const at = wholeAddress(client);
        return continueEvent(object, guest.u32(at + CLIENT.process), guest.u32(at + CLIENT.thread),
            status >>> 0) ? STATUS_SUCCESS : STATUS_INVALID_PARAMETER;
    };

    /**
     * A debuggee's event, queued for its debugger; answered with the status
     * the debugger continues it with.
     *
     * @param {any} child @param {DebugReport} report
     * @returns {Promise<number>}
     */
    const deliver = (child, report)=>{
        if (!child.debugged)
        {
            return Promise.resolve(DBG_CONTINUE);
        }
        return new Promise(answer=>{
            child.debugged.events.push({ report, answer });
            serve();
        });
    };

    return {
        deliver,

        /**
         * A debuggee has exited: its exit is the last event it reports.
         *
         * @param {any} child
         */
        exited(child){
            if (child.debugged)
            {
                child.debugged.events.push({ report: { code: DEBUG_EVENT.EXIT_PROCESS,
                    threadId: child.threadId >>> 0, exitCode: child.exitCode >>> 0 },
                answer: ()=>{
                    child.debugged = null;
                } });
                serve();
            }
        },

        /**
         * This process, a debugger, has ended, and every handle to its debug
         * objects with it: each debuggee goes as its debug object says.
         */
        debuggerEnded(){
            debuggees().forEach(debuggerGone);
        },

        /**
         * A handle to a debug object was closed: with the last, its
         * debuggees go as it says.
         *
         * @param {DebugObject} object
         */
        closed(object){
            if (!kernel.handles.holds(object))
            {
                debuggees().filter(child=>child.debugged.object === object)
                    .forEach(debuggerGone);
            }
        },

        /** The calling thread's debug object, made if it has none (CreateProcess). */
        connect,

        functions: {
            /**
             * DbgUiWaitStateChange on the calling thread's debug object, its
             * state change converted to DEBUG_EVENT: the next event of one of
             * that object's debuggees with none outstanding, waited for as
             * long as asked. Nothing within the time answers ERROR_SEM_TIMEOUT;
             * a thread with no debug object has none to wait on.
             */
            WaitForDebugEvent: {
                sig: 'BOOL WaitForDebugEvent(LPDEBUG_EVENT lpDebugEvent, DWORD dwMilliseconds)',
                /** @param {number[]} args */
                handler: ([out, timeout])=>{
                    const object = threadObject();
                    if (!object)
                    {
                        host.setLastError?.(ERROR_INVALID_HANDLE);
                        return 0;
                    }
                    if (wholeAddress(out) === 0)
                    {
                        host.setLastError?.(ERROR_SEM_TIMEOUT);
                        return 0;
                    }
                    return waitOn(object, timeout >>> 0, state=>guest.setBytes(wholeAddress(out),
                        /** @type {Uint8Array} */ (convertStateChange(
                            bufferPort(state, guest.pointerSize), 0, guest.pointerSize))),
                    { woken: 1, expired: 0, win32: true });
                },
            },

            /**
             * DbgUiContinue on the calling thread's debug object: lets the
             * debuggee's thread that reported the outstanding event go on
             * with the status. A status that is none of winnt.h's DBG_* is a
             * bad parameter, and so is DBG_REPLY_LATER before Windows 10's
             * 1709, which brought it; after, it is taken as DBG_CONTINUE and
             * that is said. No outstanding event of that process and thread
             * is a bad parameter too, and a thread with no debug object has
             * none to continue through.
             */
            ContinueDebugEvent: {
                sig: 'BOOL ContinueDebugEvent(DWORD dwProcessId, DWORD dwThreadId, '
                    + 'DWORD dwContinueStatus)',
                /** @param {number[]} args */
                handler: ([processId, threadId, status])=>{
                    let value = wholeAddress(status);
                    if (value === DBG_REPLY_LATER
                        && (host.windows?.major ?? 0) >= 10 && (host.windows?.build ?? 0) >= 16299)
                    {
                        host.divergence?.('ContinueDebugEvent',
                            'DBG_REPLY_LATER: the event is not reported again');
                        value = DBG_CONTINUE;
                    }
                    else if (!CONTINUE_STATUSES.has(value))
                    {
                        host.setLastError?.(ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    const object = threadObject();
                    if (!object)
                    {
                        host.setLastError?.(ERROR_INVALID_HANDLE);
                        return 0;
                    }
                    if (!continueEvent(object, processId, threadId, value))
                    {
                        host.setLastError?.(ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    return 1;
                },
            },

            /**
             * Attaches to a running process: it is debugged from now, tells
             * at once what it already is (`attachEvents`) and breaks in on a
             * thread of its own. Only a child the debugger hears can be
             * attached to - one run beside it; another, as the caller itself,
             * is refused as one it may not debug, and an id naming no process
             * is a bad parameter.
             */
            DebugActiveProcess: {
                sig: 'BOOL DebugActiveProcess(DWORD dwProcessId)',
                /** @param {number[]} args */
                handler: ([id])=>{
                    if ((id >>> 0) !== 0 && (id >>> 0) === (host.processId ?? 0) >>> 0)
                    {
                        host.setLastError?.(ERROR_ACCESS_DENIED);
                        return 0;
                    }
                    const child = (id >>> 0) === 0 ? null : processOf(id);
                    if (!child)
                    {
                        host.setLastError?.(ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    return attach(child, connect());
                },
            },

            /**
             * The process breaks into its debugger on a thread of its own, at
             * DbgBreakPoint. Without a debugger Windows' thread ends doing
             * nothing, and the call succeeds either way; a handle that is no
             * process is refused.
             */
            DebugBreakProcess: {
                sig: 'BOOL DebugBreakProcess(HANDLE Process)',
                /** @param {number[]} args */
                handler: ([handle])=>{
                    if ((handle >>> 0) === OWN_PROCESS)
                    {
                        return host.debugged?.() ? host.breakIn?.() ?? 1 : 1;
                    }
                    const plain = untagged(handle >>> 0);
                    const child = kernel.handles.typeOf(plain) === 'process'
                        ? kernel.handles.resolve(plain) : null;
                    if (!child)
                    {
                        host.setLastError?.(ERROR_INVALID_HANDLE);
                        return 0;
                    }
                    if (child.current)
                    {
                        return host.debugged?.() ? host.breakIn?.() ?? 1 : 1;
                    }
                    return child.debugged ? ask(child, DEBUG_BREAK) ?? 1 : 1;
                },
            },

            /**
             * A debuggee stops reporting and goes on: what it reported and
             * was not continued is continued. A process the calling thread's
             * debug object does not debug is refused as one with no debug
             * object between them, an id naming
             * no process as a bad parameter.
             */
            DebugActiveProcessStop: {
                sig: 'BOOL DebugActiveProcessStop(DWORD dwProcessId)',
                /** @param {number[]} args */
                handler: ([id])=>{
                    const child = kernel.processes.all().find(
                        (/** @type {any} */ made)=>(made.id >>> 0) === (id >>> 0));
                    if (!child)
                    {
                        host.setLastError?.(ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    if (!child.debugged || child.debugged.object !== threadObject())
                    {
                        host.setLastError?.(ERROR_INVALID_HANDLE);
                        return 0;
                    }
                    release(child, false);
                    return 1;
                },
            },

            /**
             * Whether the debuggees end when their debugger does: set on the
             * calling thread's debug object, as NtSetInformationDebugObject
             * sets it. A thread with none has nothing to set it on.
             */
            DebugSetProcessKillOnExit: {
                sig: 'BOOL DebugSetProcessKillOnExit(BOOL KillOnExit)',
                /** @param {number[]} args */
                handler: ([kill])=>{
                    const object = threadObject();
                    if (!object)
                    {
                        host.setLastError?.(ERROR_INVALID_HANDLE);
                        return 0;
                    }
                    object.killOnClose = (kill >>> 0) !== 0;
                    return 1;
                },
                // The native calls on debug objects, ntdll's, over the same
                // objects and debuggees.
                natives: {
                    /** DEBUG_KILL_ON_CLOSE is its one flag. */
                    NtCreateDebugObject: {
                        sig: 'NTSTATUS NtCreateDebugObject(PHANDLE DebugObjectHandle, '
                            + 'ACCESS_MASK, POBJECT_ATTRIBUTES, ULONG Flags)',
                        /** @param {number[]} args */
                        handler: ([out, , , flags])=>{
                            if (((flags >>> 0) & ~DEBUG_KILL_ON_CLOSE) !== 0)
                            {
                                return STATUS_INVALID_PARAMETER;
                            }
                            if (wholeAddress(out) === 0)
                            {
                                return STATUS_ACCESS_VIOLATION;
                            }
                            guest.setPtr(out, kernel.handles.open('debug-object',
                                { killOnClose: ((flags >>> 0) & DEBUG_KILL_ON_CLOSE) !== 0 }));
                            return STATUS_SUCCESS;
                        },
                    },

                    /**
                     * Its one class, DebugObjectKillProcessOnExitInformation: a
                     * ULONG of DEBUG_KILL_ON_CLOSE or 0.
                     */
                    NtSetInformationDebugObject: {
                        sig: 'NTSTATUS NtSetInformationDebugObject(HANDLE DebugObject, '
                            + 'DEBUGOBJECTINFOCLASS, PVOID, ULONG, PULONG ReturnLength)',
                        /** @param {number[]} args */
                        handler: ([handle, kind, info, length, returned])=>{
                            if ((kind >>> 0) !== DEBUG_OBJECT_KILL_PROCESS_ON_EXIT_INFORMATION)
                            {
                                return STATUS_INVALID_PARAMETER;
                            }
                            if ((length >>> 0) !== 4)
                            {
                                if (wholeAddress(returned) !== 0)
                                {
                                    guest.set32(returned, 4);
                                }
                                return STATUS_INFO_LENGTH_MISMATCH;
                            }
                            const object = objectOf(handle);
                            if (!object)
                            {
                                return STATUS_INVALID_HANDLE;
                            }
                            const value = guest.u32(wholeAddress(info));
                            if ((value & ~DEBUG_KILL_ON_CLOSE) !== 0)
                            {
                                return STATUS_INVALID_PARAMETER;
                            }
                            object.killOnClose = value !== 0;
                            return STATUS_SUCCESS;
                        },
                    },

                    /** The thread's debug object, made. */
                    DbgUiConnectToDbg: {
                        sig: 'NTSTATUS DbgUiConnectToDbg(void)',
                        handler: ()=>{
                            connect();
                            return STATUS_SUCCESS;
                        },
                    },

                    /** DebugActiveProcess's attach, on the debug object given. */
                    NtDebugActiveProcess: {
                        sig: 'NTSTATUS NtDebugActiveProcess(HANDLE Process, HANDLE DebugObject)',
                        /** @param {number[]} args */
                        handler: ([process, handle])=>{
                            const object = objectOf(handle);
                            const child = processHandle(process);
                            if (!object)
                            {
                                return STATUS_INVALID_HANDLE;
                            }
                            if (!child)
                            {
                                return (process >>> 0) === OWN_PROCESS ? STATUS_ACCESS_DENIED
                                    : STATUS_INVALID_HANDLE;
                            }
                            return attachStatus(attach(child, object));
                        },
                    },

                    /**
                     * NtDebugActiveProcess on the calling thread's debug object;
                     * the attach breaks in.
                     */
                    DbgUiDebugActiveProcess: {
                        sig: 'NTSTATUS DbgUiDebugActiveProcess(HANDLE Process)',
                        /** @param {number[]} args */
                        handler: ([process])=>{
                            const child = processHandle(process);
                            return child ? attachStatus(attach(child, connect()))
                                : STATUS_INVALID_HANDLE;
                        },
                    },

                    /**
                     * DebugActiveProcessStop on the debug object given: a process
                     * it does not debug has no port to remove.
                     */
                    NtRemoveProcessDebug: {
                        sig: 'NTSTATUS NtRemoveProcessDebug(HANDLE Process, HANDLE DebugObject)',
                        /** @param {number[]} args */
                        handler: ([process, handle])=>{
                            const object = objectOf(handle);
                            const child = processHandle(process);
                            if (!object || !child)
                            {
                                return STATUS_INVALID_HANDLE;
                            }
                            if (child.debugged?.object !== object)
                            {
                                return STATUS_PORT_NOT_SET;
                            }
                            release(child, false);
                            return STATUS_SUCCESS;
                        },
                    },

                    NtWaitForDebugEvent: {
                        sig: 'NTSTATUS NtWaitForDebugEvent(HANDLE DebugObject, '
                            + 'BOOLEAN Alertable, PLARGE_INTEGER Timeout, '
                            + 'PDBGUI_WAIT_STATE_CHANGE StateChange)',
                        /** @param {number[]} args */
                        handler: ([handle, alertable, timeout, out])=>{
                            const object = objectOf(handle);
                            return object ? nativeWait(object, alertable, timeout, out)
                                : STATUS_INVALID_HANDLE;
                        },
                    },

                    /**
                     * NtWaitForDebugEvent, alertable, on the calling thread's
                     * debug object.
                     */
                    DbgUiWaitStateChange: {
                        sig: 'NTSTATUS DbgUiWaitStateChange(PDBGUI_WAIT_STATE_CHANGE StateChange, '
                            + 'PLARGE_INTEGER Timeout)',
                        /** @param {number[]} args */
                        handler: ([out, timeout])=>{
                            const object = threadObject();
                            return object ? nativeWait(object, 1, timeout, out)
                                : STATUS_INVALID_HANDLE;
                        },
                    },

                    NtDebugContinue: {
                        sig: 'NTSTATUS NtDebugContinue(HANDLE DebugObject, PCLIENT_ID ClientId, '
                            + 'NTSTATUS ContinueStatus)',
                        /** @param {number[]} args */
                        handler: ([handle, client, status])=>{
                            const object = objectOf(handle);
                            return object ? nativeContinue(object, client, status)
                                : STATUS_INVALID_HANDLE;
                        },
                    },

                    /** NtDebugContinue through the calling thread's debug object. */
                    DbgUiContinue: {
                        sig: 'NTSTATUS DbgUiContinue(PCLIENT_ID AppClientId, '
                            + 'NTSTATUS ContinueStatus)',
                        /** @param {number[]} args */
                        handler: ([client, status])=>{
                            const object = threadObject();
                            return object ? nativeContinue(object, client, status)
                                : STATUS_INVALID_HANDLE;
                        },
                    },

                    /**
                     * The state change as the DEBUG_EVENT WaitForDebugEvent
                     * answers (`convertStateChange`); a state that is no event
                     * is unsuccessful, and whose it is is written all the same.
                     */
                    DbgUiConvertStateChangeStructure: {
                        sig: 'NTSTATUS DbgUiConvertStateChangeStructure( '
                            + 'PDBGUI_WAIT_STATE_CHANGE StateChange, LPDEBUG_EVENT DebugEvent)',
                        /** @param {number[]} args */
                        handler: ([state, out])=>{
                            const at = wholeAddress(state);
                            const event = convertStateChange(guest, at, guest.pointerSize);
                            if (event)
                            {
                                guest.setBytes(wholeAddress(out), event);
                                return STATUS_SUCCESS;
                            }
                            for (const name of ['processId', 'threadId'])
                            {
                                writeField(guest, wholeAddress(out),
                                    DEBUG_EVENT_LAYOUT.at(guest.pointerSize), name, read(guest,
                                        at, STATE_CHANGE_LAYOUT.at(guest.pointerSize), name));
                            }
                            return STATUS_UNSUCCESSFUL;
                        },
                    },
                },
            },
        },
    };
}
