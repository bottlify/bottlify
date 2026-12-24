/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The debuggee's side of an exception: told to its debugger, the thread
 * stopped until the debugger answers. One for the 32-bit dispatcher
 * (`seh.js`) and the 64-bit one (`seh64.js`), which differ in how a context's
 * instruction pointer moves.
 */

import { DBG_CONTINUE, DEBUG_EVENT } from './debug-events.js';
import { wholeAddress } from '../common/pointers.js';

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
         *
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
