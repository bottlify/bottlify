/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The debuggee's side of an exception: told to its debugger, the thread
 * stopped until it answers. One for both dispatchers (`seh.js`, `seh64.js`).
 */

import { DBG_CONTINUE, DEBUG_EVENT } from './debug-events.js';
import { wholeAddress } from '../common/pointers.js';

/** `int 0x2d`, the kernel debugger's service call: eax the service, ecx and edx its arguments. */
export const DEBUG_SERVICE = 0x2d;
/** BREAKPOINT_PRINT, BREAKPOINT_LOAD_SYMBOLS, BREAKPOINT_UNLOAD_SYMBOLS: nothing to raise without a debugger. */
const SILENT_SERVICES = new Set([1, 3, 4]);

/**
 * What an `int 0x2d` with no kernel debugger to serve it is: null for a service that only tells
 * a debugger something, which goes on one byte past the instruction as the system returns there;
 * else a breakpoint's parameters, the service and its two arguments.
 *
 * @template T @param {T} service @param {T} first @param {T} second
 * @returns {T[] | null}
 */
export const debugService = (service, first, second)=>(SILENT_SERVICES.has(Number(service))
    ? null : [service, first, second]);

/**
 * @typedef {Object} DebugStopHost
 * @property {(report: import('./debug-events.js').DebugReport) => Promise<number>}
 *     [debugReport]  This process's debugger, when its parent debugs it: told of an
 *     exception before any handler is asked, and again when none took it. Answers the
 *     status the debugger continued it with.
 * @property {() => boolean} [debugged]  Whether a debugger hears this process now:
 *     from its start, or since one attached; absent, whenever `debugReport` is given.
 */

/**
 * @param {DebugStopHost} host
 * @param {(context: number, by: number) => void} moveOn
 *        moves the instruction pointer of the context at an address
 */
export function createDebugStop(host, moveOn){
    /** Whether a debugger hears this process now. */
    const debugging = ()=>Boolean(host.debugReport) && (host.debugged?.() ?? true);
    return {
        debugging,

        /**
         * Tells this process's debugger of an exception, the thread stopped until it
         * answers and `context` its own meanwhile (`debugStop`). Whether the debugger
         * took it. An int3 (`trap` its length) shows the thread past it, as Windows
         * does; declined, the handlers see it at the int3.
         * @param {{ code: number, flags?: number, address: number,
         *     parameters?: (number | bigint)[], trap?: number }} what
         * @param {any} thread @param {number} context @param {boolean} firstChance
         * @returns {Promise<boolean>}
         */
        async taken(what, thread, context, firstChance){
            const report = host.debugReport;
            if (!report || !debugging())
            {
                return false;
            }
            if (thread)
            {
                thread.debugStop = context;
            }
            const past = what.trap ?? 0;
            if (past !== 0)
            {
                moveOn(context, past);
            }
            try
            {
                const answer = await report({ code: DEBUG_EVENT.EXCEPTION,
                    threadId: (thread?.id ?? 0) >>> 0, exception: {
                        code: what.code >>> 0, flags: what.flags ?? 0,
                        address: wholeAddress(what.address),
                        parameters: what.parameters ?? [], firstChance } });
                if (past !== 0 && answer !== DBG_CONTINUE)
                {
                    moveOn(context, -past);
                }
                return answer === DBG_CONTINUE;
            }
            finally
            {
                if (thread)
                {
                    thread.debugStop = null;
                }
            }
        },
    };
}
