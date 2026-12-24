/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The debugging interface's own calls: the thread's debug object in its
 * thread block, the breakpoint and the debug print.
 *
 * The debug objects themselves - made, set, attached through, waited on,
 * continued through, removed, and the state changes DbgUi converts - are
 * kernel32's (`kernel32/debug-events.js`, published as natives), one with
 * its debuggers' and debuggees' records. The system's own debug channel is
 * not implemented.
 *
 * Two calls are real. DbgBreakPoint is the processor's breakpoint -- an
 * `int3` in the library's own code, raised through the same fault path any
 * `int3` in the program takes, so a handler the program installed sees
 * EXCEPTION_BREAKPOINT at an address with a `ret` after it. DbgPrint is
 * formatted and goes where OutputDebugString goes: the run's log.
 */

import { STATUS } from './status.js';
import { createRefusals } from '../common/refusal.js';
import { blockLayouts } from '../kernel32/teb.js';
import { wholeAddress } from '../common/pointers.js';

/** The processor's breakpoint, as DbgBreakPoint raises it. */
const STATUS_BREAKPOINT = 0x80000003;

/** `int3; ret`: DbgBreakPoint as the system's own library has it. */
const BREAK_CODE = Uint8Array.of(0xcc, 0xc3);

/** The most DbgPrint formats: the system's own buffer. */
const DBG_PRINT_LIMIT = 512;

/** How many argument slots DbgPrint's format is read for. */
const VARIADIC_SLOTS = 32;

/**
 * @typedef {Object} DebugHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {Record<string, { handler: Function } | undefined>} kernel32
 *           RaiseException, OutputDebugStringA.
 * @property {Record<string, { handler: Function } | undefined>} crt  _snprintf.
 * @property {() => number} teb
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => boolean} free
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(call: { entry: number, args: number[], thread: any, failed: number }) =>
 *     Promise<number> | number} [guardedCall]  Calls a routine inside a frame of the
 *           host's own, `failed` answered for one that raises.
 * @property {() => number} [breakPoint]  DbgBreakPoint's address, which
 *           DbgUiRemoteBreakin calls.
 */

/**
 * @param {DebugHost} host
 */
export function createDebugFunctions(host){
    const { guest } = host;
    const { teb: TEB, peb: PEB } = blockLayouts(guest.pointerSize);
    const refuse = createRefusals({ divergence: host.divergence });
    const why = 'no debugger can attach to this process';

    /** The debug object a thread keeps with no thread block to keep it in. */
    let detached = 0;

    /**
     * The argument slots a va_list points at, as many as DbgPrint reads.
     *
     * @param {number} list
     * @returns {number[]}
     */
    const slots = list=>{
        if ((list >>> 0) === 0)
        {
            return [];
        }
        return Array.from({ length: VARIADIC_SLOTS }, (_, at)=>guest.ptr(wholeAddress(list)
            + at * guest.pointerSize));
    };

    /** @type {Record<string, any>} */
    const functions = {
        /**
         * The handler stands in only where the code is not run: a direct
         * call from the host raises the same exception through
         * RaiseException.
         */
        DbgBreakPoint: {
            sig: 'VOID DbgBreakPoint(void)',
            code: ()=>BREAK_CODE, long: ()=>BREAK_CODE,
            handler: ()=>host.kernel32.RaiseException?.handler([STATUS_BREAKPOINT, 0, 0, 0]) ?? 0,
        },

        /**
         * Formatted as the C runtime formats, cut at the system's 512 bytes,
         * and handed to OutputDebugStringA -- nothing shows, the log has it.
         */
        DbgPrint: {
            sig: 'ULONG DbgPrint(PCSTR Format, ...)',
            convention: 'cdecl',
            argBytes: 4 + VARIADIC_SLOTS * 4,
            /** @param {number[]} args */
            handler: args=>{
                const format = wholeAddress(args[0]);
                if (format === 0)
                {
                    return STATUS.SUCCESS;
                }
                const print = host.crt._snprintf;
                const say = host.kernel32.OutputDebugStringA;
                const buffer = host.allocate(DBG_PRINT_LIMIT + 1);
                if (!print || !say || buffer === 0)
                {
                    say?.handler([format]);
                    return STATUS.SUCCESS;
                }
                print.handler([buffer, DBG_PRINT_LIMIT, ...args]);
                guest.set8(buffer + DBG_PRINT_LIMIT, 0);
                say.handler([buffer]);
                host.free(buffer);
                return STATUS.SUCCESS;
            },
        },

        /**
         * DbgPrint's message, whatever component and level it is filed under:
         * the log keeps them all, as a debugger asking for all would.
         */
        DbgPrintEx: {
            sig: 'ULONG DbgPrintEx(ULONG ComponentId, ULONG Level, PCSTR Format, ...)',
            convention: 'cdecl',
            argBytes: 12 + VARIADIC_SLOTS * 4,
            /** @param {number[]} args */
            handler: args=>functions.DbgPrint.handler(args.slice(2)),
        },

        /** DbgPrintEx with its arguments where the va_list points. */
        vDbgPrintEx: {
            sig: 'ULONG vDbgPrintEx(ULONG ComponentId, ULONG Level, PCCH Format, va_list)',
            /** @param {number[]} args */
            handler: ([, , format, list])=>functions.DbgPrint.handler([format, ...slots(list)]),
        },

        /** The prefix, then the message, as one line. */
        vDbgPrintExWithPrefix: {
            sig: 'ULONG vDbgPrintExWithPrefix(PCCH Prefix, ULONG ComponentId, ULONG Level, '
                + 'PCCH Format, va_list)',
            /** @param {number[]} args */
            handler: ([prefix, , , format, list])=>{
                const lead =
                    wholeAddress(prefix) === 0 ? '' : host.guest.cstr(wholeAddress(prefix),
                        DBG_PRINT_LIMIT);
                const print = host.crt._snprintf;
                const say = host.kernel32.OutputDebugStringA;
                const buffer = host.allocate(DBG_PRINT_LIMIT + 1);
                if (!print || !say || buffer === 0 || wholeAddress(format) === 0)
                {
                    return STATUS.SUCCESS;
                }
                const head = Uint8Array.from([...lead].map(ch=>ch.charCodeAt(0) & 0xff))
                    .subarray(0, DBG_PRINT_LIMIT);
                guest.setBytes(buffer, head);
                print.handler([buffer + head.length, DBG_PRINT_LIMIT - head.length, format,
                    ...slots(list)]);
                guest.set8(buffer + DBG_PRINT_LIMIT, 0);
                say.handler([buffer]);
                host.free(buffer);
                return STATUS.SUCCESS;
            },
        },

        /**
         * The prompt said, and no answer: no debugger is attached to type one,
         * so the response is empty and its length 0.
         */
        DbgPrompt: {
            sig: 'ULONG DbgPrompt(PCCH Prompt, PCH Response, ULONG MaximumResponseLength)',
            /** @param {number[]} args */
            handler: ([prompt, response, most])=>{
                if (wholeAddress(prompt) !== 0)
                {
                    host.kernel32.OutputDebugStringA?.handler([prompt]);
                }
                if (wholeAddress(response) !== 0 && (most >>> 0) !== 0)
                {
                    guest.set8(wholeAddress(response), 0);
                }
                return 0;
            },
        },

        /**
         * The handle the calling thread keeps in its thread block, where the
         * system keeps it: whatever was set, NULL before anything was.
         */
        DbgUiGetThreadDebugObject: {
            sig: 'HANDLE DbgUiGetThreadDebugObject(void)',
            handler: ()=>{
                const teb = host.teb();
                if (teb === 0)
                {
                    return detached;
                }
                return guest.ptr(teb + TEB.DEBUG_OBJECT);
            },
        },

        DbgUiSetThreadDebugObject: {
            sig: 'VOID DbgUiSetThreadDebugObject(HANDLE DebugObject)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const teb = host.teb();
                if (teb === 0)
                {
                    detached = handle >>> 0;
                }
                else
                {
                    guest.setPtr(teb + TEB.DEBUG_OBJECT, handle);
                }
                return 0;
            },
        },

        /**
         * The routine a debugger's break-in thread runs: DbgBreakPoint when the
         * process block says it is debugged, inside a frame that takes what it
         * raises - so a debugger that declines the breakpoint sees the thread
         * end, not the process die of it.
         */
        DbgUiRemoteBreakin: {
            sig: 'VOID DbgUiRemoteBreakin(PVOID Context)',
            handler: ()=>{
                const teb = host.teb();
                const peb = teb === 0 ? 0 : guest.ptr(teb + TEB.PEB);
                const entry = host.breakPoint?.() ?? 0;
                return peb === 0 || guest.u8(peb + PEB.BEING_DEBUGGED) === 0 || entry === 0 ? 0
                    : host.guardedCall?.({ entry, args: [], thread: undefined, failed: 0 }) ?? 0;
            },
        },

        DbgUiIssueRemoteBreakin: refuse('NTSTATUS DbgUiIssueRemoteBreakin(HANDLE Process)',
            { answer: STATUS.NOT_IMPLEMENTED, why }),

        /** The kernel debugger's own channel, of which there is none. */
        NtSystemDebugControl: refuse('NTSTATUS NtSystemDebugControl(SYSDBG_COMMAND, PVOID, ULONG, '
            + 'PVOID, ULONG, PULONG)', {
            answer: STATUS.NOT_IMPLEMENTED, why: 'there is no kernel debugger',
        }),
    };
    return functions;
}
