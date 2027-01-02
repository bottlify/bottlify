/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MSVCR120.DLL, the Visual C++ 2013 runtime: the 2005 one's table
 * (`msvcr80.js`), C99's maths and number readings, which the universal runtime
 * has too, and what this runtime's own start-up and stack check ask of
 * kernel32 through it. Its Concurrency classes are not here.
 */

import { MSVCR120_SECOND_NAMES } from './second-names.js';
import { PLAIN_ENVIRONMENT } from './fenv.js';
import { longLongReadings } from './convert.js';
import { localeNameList } from './locale.js';
import { createMsvcr80Functions } from './msvcr80.js';
import { createUcrtMathFunctions } from './ucrt-math.js';
import { cdecl } from './cdecl.js';
import { PRINTERS_2013 } from './functions.js';
import { asCaller } from '../after-wait.js';

/** x86-64's CONTEXT.Rip. */
const CONTEXT_RIP = 0xf8;
/** GetCurrentProcess's answer. */
const CURRENT_PROCESS = 0xffffffff;

/**
 * @typedef {import('./msvcr80.js').Msvcr80Host & Partial<import('./ucrt-math.js').UcrtMathHost>
 *     & Parameters<typeof asCaller>[0] & { kernel32: () => Record<string, any> }} Msvcr120Host
 *     `fpu`: absent, nothing that answers a float or a double is added.
 */

/**
 * @param {Record<string, any>} msvcrt  msvcrt.dll's table.
 * @param {Msvcr120Host} host
 * @returns {Record<string, any>}
 */
export function createMsvcr120Functions(msvcrt, host){
    const { guest, kernel32, fpu } = host;

    /**
     * The registers of the frame above the caller's, as the stack check reports
     * a smashed frame by the code that called into it.
     *
     * @param {Record<string, any>} crt @param {number} out
     */
    const capturePrevious = async(crt, out)=>{
        const { RtlCaptureContext, RtlLookupFunctionEntry, RtlVirtualUnwind } = kernel32();
        const as = asCaller(host);
        RtlCaptureContext.handler([out]);
        const scratch = Number(crt.malloc.handler([24]));
        if (scratch === 0)
        {
            return 0;
        }
        const pc = [guest.u32(out + CONTEXT_RIP), guest.u32(out + CONTEXT_RIP + 4)];
        const entry = Number(await as(()=>RtlLookupFunctionEntry.handler([...pc, scratch, 0])));
        if (entry !== 0)
        {
            await as(()=>RtlVirtualUnwind.handler([0, guest.u32(scratch), guest.u32(scratch + 4),
                ...pc, entry, out, scratch + 8, scratch + 16, 0]));
        }
        as(()=>crt.free.handler([scratch]));
        return 0;
    };

    return createMsvcr80Functions(msvcrt, { ...host, library: 'MSVCR120.dll',
        secondNames: MSVCR120_SECOND_NAMES,
        later: (crt, fail)=>({
            ...fpu ? createUcrtMathFunctions({ ...host, fpu,
                environment: PLAIN_ENVIRONMENT, errno: code=>{
                    fail(code);
                } }) : {},
            ...longLongReadings(crt),
            ___lc_locale_name_func: localeNameList(
                (count, size)=>crt.calloc.handler([count, size]), // cold: once a table
                guest.pointerSize),
            .../** @type {any} */ (crt)[PRINTERS_2013] ?? {},
            __crtSetUnhandledExceptionFilter: cdecl(
                'LPTOP_LEVEL_EXCEPTION_FILTER '
                    + '__crtSetUnhandledExceptionFilter(LPTOP_LEVEL_EXCEPTION_FILTER filter)',
                args=>kernel32().SetUnhandledExceptionFilter.handler(args)),
            /** The program's own filter taken off first: only the system's reports. */
            __crtUnhandledException: cdecl(
                'LONG __crtUnhandledException(EXCEPTION_POINTERS *pointers)',
                args=>{
                    kernel32().SetUnhandledExceptionFilter.handler([0]);
                    return kernel32().UnhandledExceptionFilter.handler(args);
                }),
            __crtTerminateProcess: cdecl('void __crtTerminateProcess(UINT code)',
                ([code])=>kernel32().TerminateProcess.handler([CURRENT_PROCESS, code])),
            __crtSleep: cdecl('void __crtSleep(DWORD milliseconds)',
                args=>kernel32().Sleep.handler(args)),
            ...guest.pointerSize === 8 ? {
                __crtCaptureCurrentContext: cdecl(
                    'void __crtCaptureCurrentContext(CONTEXT *context)',
                    args=>kernel32().RtlCaptureContext.handler(args)),
                __crtCapturePreviousContext: cdecl(
                    'void __crtCapturePreviousContext(CONTEXT *context)',
                    ([out])=>capturePrevious(crt, out)),
            } : {},
        }) });
}
