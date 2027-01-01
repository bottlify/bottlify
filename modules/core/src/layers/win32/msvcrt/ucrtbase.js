/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * UCRTBASE.DLL, the Universal CRT every Visual C++ from 2015 on links against
 * -- and that Windows 10 answers the `api-ms-win-crt-*` API sets with, so a
 * program importing `api-ms-win-crt-stdio-l1-1-0.dll` binds here too
 * (`moduleKeyOf`). Its functions are msvcrt's and the 2005 runtime's under the
 * same names, so their entries rather than a second copy of each; what is new
 * is how a program reaches some of them:
 *
 * - **stdio through common entries.** The headers make `printf` and the rest
 *   inline wrappers over `__stdio_common_vfprintf` and its siblings, which take
 *   a 64-bit options word first (two stack slots on x86), the stream or
 *   buffer, the format, a locale and the `va_list`. The streams are reached by
 *   `__acrt_iob_func(index)`, the records msvcrt's `_iob` holds.
 * - **start-up by steps.** The start-up code asks for the argument vector and
 *   the environment to be made (`_configure_narrow_argv`,
 *   `_initialize_narrow_environment`) before it reads `__p___argv`, registers
 *   `atexit` handlers through `_crt_atexit`, and a DLL keeps its own exit table
 *   (`_initialize_onexit_table`, `_register_onexit_function`,
 *   `_execute_onexit_table`).
 */

import { INVALID_PARAMETERS, createInvalidParameterRuntime, watchedExports }
    from './invalid-parameter.js';
import { addSecondNames, UCRTBASE_SECOND_NAMES } from './second-names.js';
import { longLongReadings, STANDARD_NUMBERS } from './convert.js';
import { SYSTEM_ERRORS } from './errors.js';
import { cdecl, VARIADIC_SLOTS } from './cdecl.js';
import { STANDARD_SCAN } from './scan.js';
import { PRINT_STYLE } from './format.js';
import { S_PERMISSIONS, UNIVERSAL_STATS } from './io.js';
import { UNIVERSAL_LOCALES } from './locale-objects.js';
import { fileLayout } from './stdio.js';
import { STANDARD_TIME_FORMATS } from './time.js';
import { UNIVERSAL_CXX } from './classes.js';
import { UNIVERSAL_EH } from './eh.js';
import { UNIVERSAL_THREADS, noThread } from './threads.js';
import { guestEntry } from './guest-code.js';
import * as inGuestPrint from './inguest-print.js';
import { COMPILED as PRINT_CODE } from './inguest-print.calls.js';
import { createUcrtMathFunctions } from './ucrt-math.js';
import { wholeAddress } from '../common/pointers.js';
import { errnoAt, roomAt } from './thread-words.js';
import { signed } from '../../../system/signature.js';
import { afterWait } from '../after-wait.js';

const EINVAL = 22;
const ERANGE = 34;
/** `_TRUNCATE`: a count that asks for as much as fits. */
const TRUNCATE = 0xffffffff;
/**
 * The options bit of `__stdio_common_vsprintf` and its wide twin that asks for
 * C99's snprintf: the text cut to fit and always terminated, the answer the
 * length it would have had. Without it the legacy `_vsnprintf`: -1 when the
 * text does not fit, and no terminator then.
 */
const STANDARD_SNPRINTF_BEHAVIOR = 0x2;
/** The legacy behaviour's other bit: a cut text is terminated after all. */
const LEGACY_VSPRINTF_NULL_TERMINATION = 0x1;
/**
 * The options bits that keep the printers writing as msvcrt did: its
 * infinities and NaNs ("1.#INF00") and %e's exponent at three digits. Without
 * them the universal runtime writes C99's "inf" and "nan" and two digits.
 */
const LEGACY_MSVCRT_COMPATIBILITY = 0x8;
const LEGACY_THREE_DIGIT_EXPONENTS = 0x10;
/** The options bit that rounds a digit exactly halfway to even, as C does. */
const STANDARD_ROUNDING = 0x20;
/** The bit of `__stdio_common_vsscanf` and its kin that makes `%s` and `%c` take a size after each pointer. */
const SECURE_SCANF = 0x1;
/** DLL_PROCESS_DETACH: what a thread-local exit callback is told at exit. */
const PROCESS_DETACH = 0;

/**
 * @typedef {Object} UcrtHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {(values: Record<string, number>) => void} [setRegisters]
 * @property {import('../common/guest.js').Guest} guest  At the process's pointer
 *           width: what the handlers, the functions whose code runs in the
 *           guest (`guestEntry`) and the math read and write.
 * @property {(entry: number, args: number[], thread?: any) => any} callGuest
 * @property {() => any} [currentThread]
 * @property {{ narrow: () => number, wide: () => number }} [commandLine]  Where
 *     GetCommandLineA and GetCommandLineW keep the process's command line.
 * @property {import('./float.js').FloatHost} [fpu]  Absent, nothing that
 *     answers a float or a double is added.
 * @property {(index: number) => Uint32Array} [readXmm]
 * @property {(index: number, words: Uint32Array) => void} [writeXmm]
 */

/**
 * @param {Record<string, any>} crt  The 2005 runtime's table, itself msvcrt's
 *     and that runtime's additions (`createMsvcr80Functions`).
 * @param {UcrtHost} host
 * @returns {Record<string, any>}
 */
export function createUcrtbaseFunctions(crt, host){
    const { guest } = host;
    const andThen = afterWait(host);
    /** A pointer's bytes: four, or eight in a 64-bit process. */
    const pointer = guest.pointerSize;
    /** The calling thread's errno, set. @param {number} code */
    const fail = code=>{
        guest.set32(errnoAt(crt), code);
        seam?.watch.note(code);
        return code;
    };
    /**
     * `run` with the 2005 runtime's printers writing as a common entry's
     * options word asks: %a and %F known, every digit of the binary value,
     * C99's infinities and two-digit exponents unless the legacy bits keep
     * msvcrt's, and ties to even under STANDARD_ROUNDING.
     *
     * @template T
     * @param {number} options @param {() => T} run
     * @returns {T}
     */
    const styled = (options, run)=>{
        const style = /** @type {any} */ (crt)[PRINT_STYLE];
        return style ? style.during({
            exponentDigits: (options & LEGACY_THREE_DIGIT_EXPONENTS) !== 0 ? 3 : 2,
            standardSpecials: (options & LEGACY_MSVCRT_COMPATIBILITY) === 0,
            c99Conversions: true,
            exactDigits: true,
            evenTies: (options & STANDARD_ROUNDING) !== 0,
        }, run) : run();
    };

    /** @param {number} handler @param {number[]} args @param {any} [thread] */
    const call = (handler, args, thread = host.currentThread?.())=>
        host.callGuest(handler, args, thread);

    const seam = /** @type {any} */ (crt)[INVALID_PARAMETERS];
    // The universal runtime's own handler, and each thread's (decisions.md A255).
    const invalid = createInvalidParameterRuntime({
        library: 'ucrtbase.dll',
        threadLocal: true,
        callGuest: host.callGuest,
        currentThread: host.currentThread,
        exitProcess: seam?.exitProcess,
        report: seam?.report,
    });
    /** What the printers' code is placed with, and whose room their handlers write a number in. */
    const printTables = (/** @type {any} */ _, /** @type {32 | 64} */ bits)=>
        ({ PRINT_ROOM: roomAt(bits / 8) }); // cold: as it is placed
    /** @param {string} name @param {(args: number[]) => any} handler */
    const toldOf = (name, handler)=>seam?.told?.(name, handler, 4, 2) ?? handler;
    const printHost = { ...host, teb: seam?.words?.room ?? (()=>0) };

    /** What `_set_app_type` was given: unknown until the start-up says. */
    let appType = 0;
    /** What `at_quick_exit` registered, run backwards by `quick_exit`. @type {number[]} */
    const quickExit = [];

    /**
     * A format that failed, or a call with no buffer: the length the text
     * needs when no buffer and no count is how the caller asked for it, and
     * otherwise -1 with EINVAL.
     *
     * @param {number} length @param {number} buffer @param {number} count
     */
    const refused = (length, buffer, count)=>{
        if (length >= 0 && wholeAddress(buffer) === 0 && (count >>> 0) === 0)
        {
            return length;
        }
        fail(EINVAL);
        return -1;
    };

    /**
     * A narrow `_vsnprintf`-family answer under either behaviour the options
     * word picks.
     *
     * @param {number} options @param {number} buffer @param {number} count
     * @param {number} format @param {number} list
     */
    const narrowCounted = (options, buffer, count, format, list)=>{
        const length = crt._vscprintf.handler([format, list]) | 0;
        if (length < 0 || wholeAddress(buffer) === 0)
        {
            // No buffer is how a caller asks how much room the text needs.
            return refused(length, buffer, count);
        }
        if (options & STANDARD_SNPRINTF_BEHAVIOR)
        {
            if ((count >>> 0) === 0)
            {
                return length;
            }
            const room = (count >>> 0) - 1;
            crt._vsnprintf.handler([buffer, room, format, list]);
            guest.set8(wholeAddress(buffer) + Math.min(length, room), 0);
            return length;
        }
        const written = crt._vsnprintf.handler([buffer, count, format, list]) | 0;
        if (written < 0 && (options & LEGACY_VSPRINTF_NULL_TERMINATION) && (count >>> 0) > 0)
        {
            guest.set8(wholeAddress(buffer) + (count >>> 0) - 1, 0);
        }
        return written;
    };

    /**
     * The same in wide characters.
     *
     * @param {number} options @param {number} buffer @param {number} count
     * @param {number} format @param {number} list
     */
    const wideCounted = (options, buffer, count, format, list)=>{
        const length = crt._vsnwprintf.handler([0, 0, format, list]) | 0;
        if (length < 0 || wholeAddress(buffer) === 0)
        {
            return refused(length, buffer, count);
        }
        if (options & STANDARD_SNPRINTF_BEHAVIOR)
        {
            if ((count >>> 0) === 0)
            {
                return length;
            }
            const room = (count >>> 0) - 1;
            crt._vsnwprintf.handler([buffer, room, format, list]);
            guest.set16(wholeAddress(buffer) + Math.min(length, room) * 2, 0);
            return length;
        }
        const written = crt._vsnwprintf.handler([buffer, count, format, list]) | 0;
        if (written < 0 && (options & LEGACY_VSPRINTF_NULL_TERMINATION) && (count >>> 0) > 0)
        {
            guest.set16(wholeAddress(buffer) + ((count >>> 0) - 1) * 2, 0);
        }
        return written;
    };

    /**
     * The pointers a scanf's `va_list` holds, as many as the variadic entry
     * takes: each conversion reads the next.
     *
     * @param {number} list
     */
    const pointersAt = list=>Array.from({ length: VARIADIC_SLOTS },
        (_, index)=>guest.ptr(wholeAddress(list) + index * pointer));

    /** What `_register_thread_local_exe_atexit_callback` was given, until exit calls it. */
    let threadLocalExit = 0;
    /** `___lc_locale_name_func`'s array and `__sys_nerr`'s variable, made when first asked for. */
    let localeNames = 0;
    let errorCount = 0;

    /**
     * The command line WinMain is handed: past the program's name -- quoted or
     * not, a quote anywhere in it opening or closing a quoted span -- and the
     * blanks after it, every unit at or below a space one.
     *
     * @param {number} line  The command line. @param {number} unit  1 or 2 bytes.
     */
    const pastProgramName = (line, unit)=>{
        if (wholeAddress(line) === 0)
        {
            return 0;
        }
        /** @param {number} at */
        const read = at=>(unit === 1 ? guest.u8(at) : guest.u16(at));
        let at = wholeAddress(line);
        let quoted = false;
        for (let code = read(at); code > 0x20 || code !== 0 && quoted; code = read(at))
        {
            quoted = code === 0x22 ? !quoted : quoted;
            at += unit;
        }
        while (read(at) !== 0 && read(at) <= 0x20)
        {
            at += unit;
        }
        return at;
    };

    /**
     * What exit and _cexit do before atexit's handlers: the exe's
     * thread-local destructors, through the callback it registered, told the
     * process is detaching -- once.
     *
     * @param {() => any} then
     */
    const exitingThreadLocals = then=>{
        const callback = threadLocalExit;
        threadLocalExit = 0;
        return callback === 0 ? then()
            : Promise.resolve(call(callback, [0, PROCESS_DETACH, 0])).then(then);
    };

    /**
     * `_W_Getdays` and `_W_Getmonths`: the narrow list the runtime makes,
     * as a wide string of its own from the heap, the narrow one freed.
     *
     * @param {string} sig @param {Record<string, any>} narrow
     */
    const widened = (sig, narrow)=>({
        sig,
        convention: 'cdecl',
        handler: ()=>{
            const text = wholeAddress(narrow.handler([]));
            if (text === 0)
            {
                return text;
            }
            const read = guest.cstr(text, 4096);
            crt.free.handler([text]);
            const wide = wholeAddress(crt.malloc.handler([(read.length + 1) * 2]));
            if (wide !== 0)
            {
                guest.writeWide(wide, read);
            }
            return wide;
        },
    });

    const atQuickExit = cdecl('int at_quick_exit(void (*function)(void))', ([fn])=>{
        quickExit.push(wholeAddress(fn));
        return 0;
    });

    /** The 2005 runtime's strftime family as the universal runtime has it. */
    const standardTime = /** @type {any} */ (crt)[STANDARD_TIME_FORMATS];

    /** @type {Record<string, any>} */
    const exports = {
        ...crt,
        ...host.fpu ? createUcrtMathFunctions({ fpu: host.fpu,
            setRegisters: host.setRegisters, errno: code=>{
                fail(code);
            }, guest,
            ...host.readXmm && host.writeXmm ? { readXmm: host.readXmm, writeXmm: host.writeXmm }
                : {} }) : {},

        /** Stdin, stdout and stderr are 0, 1 and 2. */
        __acrt_iob_func: {
            sig: 'FILE *__acrt_iob_func(unsigned index)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([index])=>wholeAddress(crt.__iob_func.handler([]))
                + (index >>> 0) * fileLayout(pointer).size,
        },

        __stdio_common_vfprintf: {
            sig: 'int __stdio_common_vfprintf(unsigned __int64 options, FILE *stream, '
                + 'const char *format, _locale_t locale, va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([options, , stream, format, , list])=>styled(options,
                ()=>crt.vfprintf.handler([stream, format, list])),
        },

        /** The same with a wide format, to a stream. */
        __stdio_common_vfwprintf: {
            sig: 'int __stdio_common_vfwprintf(unsigned __int64 options, FILE *stream, '
                + 'const wchar_t *format, _locale_t locale, va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([options, , stream, format, , list])=>styled(options,
                ()=>crt.vfwprintf.handler([stream, format, list])),
        },

        .../** @type {any} */ (crt)[UNIVERSAL_LOCALES]?.(),
        .../** @type {any} */ (crt)[UNIVERSAL_STATS] ?? {},

        // conio.h's printers, and its readers, which find no key to read.
        ...Object.fromEntries(['', '_s', '_p'].flatMap(strict=>[['vcprintf', 'char'],
            ['vcwprintf', 'wchar_t']].map(([printer, type])=>{
            const name = `__conio_common_${printer}${strict}`;
            return [name, cdecl(`int ${name}(unsigned __int64 options, const ${type} *format, `
                + '_locale_t locale, va_list args)', ([options, , format, , list])=>
                styled(options, ()=>crt[`_${printer}${strict}`].handler([format, list])), -1)];
        }))),
        ...Object.fromEntries([['vcscanf', 'char'], ['vcwscanf', 'wchar_t']].map(([name, type])=>
            [`__conio_common_${name}`, cdecl(`int __conio_common_${name}(unsigned __int64 options, `
                + `const ${type} *format, _locale_t locale, va_list args)`, ()=>-1, -1)])),

        /**
         * `sprintf`, `snprintf` and `_vsnprintf` all come here; the options
         * word says which of them the caller is.
         */
        __stdio_common_vsprintf: signed(
            'int __stdio_common_vsprintf(unsigned __int64 options, '
                + 'char *buffer, size_t count, const char *format, _locale_t locale, va_list args)',
            guestEntry(inGuestPrint.__stdio_common_vsprintf,
                PRINT_CODE.__stdio_common_vsprintf, printHost, {
                    tables: printTables,
                    /** @param {number[]} args */
                    handler: toldOf('__stdio_common_vsprintf', ([options, , buffer, count,
                        format, , list])=>styled(options, ()=>
                        narrowCounted(options, buffer, count, format, list))),
                })),

        /** The same in wide characters. */
        __stdio_common_vswprintf: signed(
            'int __stdio_common_vswprintf(unsigned __int64 options, wchar_t *buffer, '
                + 'size_t count, const wchar_t *format, _locale_t locale, va_list args)',
            guestEntry(inGuestPrint.__stdio_common_vswprintf,
                PRINT_CODE.__stdio_common_vswprintf, printHost, {
                    tables: printTables,
                    /** @param {number[]} args */
                    handler: toldOf('__stdio_common_vswprintf', ([options, , buffer, count,
                        format, , list])=>styled(options, ()=>
                        wideCounted(options, buffer, count, format, list))),
                })),

        __stdio_common_vsprintf_s: signed(
            'int __stdio_common_vsprintf_s(unsigned __int64 options, '
                + 'char *buffer, size_t size, const char *format, _locale_t locale, va_list args)',
            guestEntry(inGuestPrint.__stdio_common_vsprintf_s,
                PRINT_CODE.__stdio_common_vsprintf_s, printHost, {
                    tables: printTables,
                    /** @param {number[]} args */
                    handler: toldOf('__stdio_common_vsprintf_s', ([options, , buffer, size,
                        format, , list])=>styled(options, ()=>
                        crt.vsprintf_s.handler([buffer, size, format, list]))),
                })),

        __stdio_common_vsnprintf_s: {
            sig: 'int __stdio_common_vsnprintf_s(unsigned __int64 options, char *buffer, '
                + 'size_t size, size_t count, const char *format, _locale_t locale, va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([options, , buffer, size, count, format, , list])=>styled(options,
                ()=>crt._vsnprintf_s.handler([buffer, size, count, format, list])),
        },

        /**
         * The secure variant (`sscanf_s`) takes a size after each `%s` and `%c`
         * pointer; the count bounds the input, all of it when it is -1.
         */
        __stdio_common_vsscanf: {
            sig: 'int __stdio_common_vsscanf(unsigned __int64 options, const char *buffer, '
                + 'size_t count, const char *format, _locale_t locale, va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([options, , buffer, count, format, , list])=>{
                const pointers = pointersAt(list);
                const scans = /** @type {any} */ (crt)[STANDARD_SCAN];
                const secure = (options & SECURE_SCANF) !== 0;
                if ((count >>> 0) !== TRUNCATE)
                {
                    return (secure ? scans._snscanf_s : scans._snscanf)
                        .handler([buffer, count, format, ...pointers]);
                }
                return (secure ? scans.sscanf_s : scans.sscanf)
                    .handler([buffer, format, ...pointers]);
            },
        },

        __stdio_common_vfscanf: {
            sig: 'int __stdio_common_vfscanf(unsigned __int64 options, FILE *stream, '
                + 'const char *format, _locale_t locale, va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([, , stream, format, , list])=>
                crt.fscanf.handler([stream, format, ...pointersAt(list)]),
        },

        /** What kind of program this is, for its error messages. */
        _set_app_type: {
            sig: 'int _set_app_type(_crt_app_type type)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([type])=>{
                appType = type >>> 0;
                return crt.__set_app_type.handler([type]);
            },
        },

        _query_app_type: {
            sig: '_crt_app_type _query_app_type(void)',
            convention: 'cdecl',
            handler: ()=>appType,
        },

        /**
         * The vector is made the first time anything asks for it
         * (`__p___argv`), whichever mode: Windows expands no wildcards for a
         * program, and the runtime does only when it was linked to.
         */
        _configure_narrow_argv: {
            sig: 'errno_t _configure_narrow_argv(_crt_argv_mode mode)',
            convention: 'cdecl',
            handler: ()=>0,
        },
        _configure_wide_argv: { sig: 'errno_t _configure_wide_argv(_crt_argv_mode mode)',
            convention: 'cdecl', handler: ()=>0 },

        // The environment and its wide twin are made when first read.
        _initialize_narrow_environment: {
            sig: 'int _initialize_narrow_environment(void)',
            convention: 'cdecl',
            handler: ()=>0,
        },
        _initialize_wide_environment: { sig: 'int _initialize_wide_environment(void)',
            convention: 'cdecl', handler: ()=>0 },

        /** The environment main is handed. */
        _get_initial_narrow_environment: {
            sig: 'char **_get_initial_narrow_environment(void)',
            convention: 'cdecl',
            handler: ()=>guest.ptr(crt.__p__environ.handler([])),
        },

        _get_initial_wide_environment: {
            sig: 'wchar_t **_get_initial_wide_environment(void)',
            convention: 'cdecl',
            handler: ()=>guest.ptr(crt.__p__wenviron.handler([])),
        },

        /** `atexit` as the start-up registers it. */
        _crt_atexit: crt.atexit,

        at_quick_exit: atQuickExit,
        /** The same as the start-up calls it. */
        _crt_at_quick_exit: atQuickExit,

        /**
         * What `at_quick_exit` registered, last first, and the process ends
         * as `_exit` ends it -- none of `atexit`'s handlers, no flush.
         */
        quick_exit: {
            sig: 'void quick_exit(int status)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([status])=>{
                const thread = host.currentThread?.();
                return andThen(quickExit.splice(0).reverse()
                    .reduce((waiting, fn)=>waiting.then(()=>call(fn, [], thread)),
                        Promise.resolve(0)), ()=>crt._exit.handler([status]));
            },
        },

        /**
         * A table of exit functions a DLL keeps in its own variables: three
         * pointers, the array's first entry, one past its last and one past
         * its room. Empty, until something is registered.
         */
        _initialize_onexit_table: {
            sig: 'int _initialize_onexit_table(_onexit_table_t *table)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([table])=>{
                if (wholeAddress(table) === 0)
                {
                    return -1;
                }
                // One already holding functions is left as it is.
                if (guest.ptr(wholeAddress(table)) === guest.ptr(wholeAddress(table) + 2 * pointer))
                {
                    guest.fill(table, 0, 3 * pointer);
                }
                return 0;
            },
        },

        /**
         * Appended at the end, the array grown from the runtime's heap when it
         * is full -- `_execute_onexit_table` frees it.
         */
        _register_onexit_function: {
            sig: 'int _register_onexit_function(_onexit_table_t *table, _onexit_t function)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([table, fn])=>{
                if (wholeAddress(table) === 0)
                {
                    return -1;
                }
                const at = wholeAddress(table);
                let first = guest.ptr(at);
                let last = guest.ptr(at + pointer);
                let end = guest.ptr(at + 2 * pointer);
                if (last === end)
                {
                    const used = first === 0 ? 0 : (last - first) / pointer;
                    const room = Math.max(8, used * 2);
                    const grown = wholeAddress(crt.realloc.handler([first, room * pointer]));
                    if (grown === 0)
                    {
                        return -1;
                    }
                    first = grown;
                    last = grown + used * pointer;
                    end = grown + room * pointer;
                }
                guest.setPtr(last, fn);
                guest.setPtr(at, first);
                guest.setPtr(at + pointer, last + pointer);
                guest.setPtr(at + 2 * pointer, end);
                return 0;
            },
        },

        /**
         * Each function, last registered first, and the table emptied and its
         * array freed before they run, so a handler that registers another
         * starts a new table rather than walking the old one.
         */
        _execute_onexit_table: {
            sig: 'int _execute_onexit_table(_onexit_table_t *table)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([table])=>{
                if (wholeAddress(table) === 0)
                {
                    return -1;
                }
                const at = wholeAddress(table);
                const first = guest.ptr(at);
                const last = guest.ptr(at + pointer);
                const functions = first === 0 ? [] : Array.from(
                    { length: (last - first) / pointer },
                    (_, index)=>guest.ptr(first + index * pointer));
                guest.fill(at, 0, 3 * pointer);
                if (first !== 0)
                {
                    crt.free.handler([first]);
                }
                const thread = host.currentThread?.();
                return functions.reverse().filter(fn=>fn !== 0)
                    .reduce((waiting, fn)=>waiting.then(()=>call(fn, [], thread)),
                        Promise.resolve(0))
                    .then(()=>0);
            },
        },

        /**
         * The one installed before. The runtime calls it for every argument
         * one of its functions refuses, the thread's own first if it has one,
         * and the function then answers its documented failure; with neither,
         * the process ends (decisions.md A255).
         */
        _set_invalid_parameter_handler: {
            sig: '_invalid_parameter_handler '
                + '_set_invalid_parameter_handler(_invalid_parameter_handler handler)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([handler])=>invalid.set(handler),
        },

        _get_invalid_parameter_handler: {
            sig: '_invalid_parameter_handler _get_invalid_parameter_handler(void)',
            convention: 'cdecl',
            handler: ()=>invalid.get(),
        },

        /**
         * The calling thread's own, asked before the process's.
         */
        _set_thread_local_invalid_parameter_handler: {
            sig: '_invalid_parameter_handler '
                + '_set_thread_local_invalid_parameter_handler(_invalid_parameter_handler handler)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([handler])=>invalid.setThread?.(handler) ?? 0,
        },
        _get_thread_local_invalid_parameter_handler: {
            sig: '_invalid_parameter_handler _get_thread_local_invalid_parameter_handler(void)',
            convention: 'cdecl',
            handler: ()=>invalid.getThread?.() ?? 0,
        },

        /**
         * The handler with nothing known and the caller goes on (and fails
         * with EINVAL); with none, the process ends as `_invoke_watson` ends it.
         */
        _invalid_parameter_noinfo: {
            sig: 'void _invalid_parameter_noinfo(void)',
            convention: 'cdecl',
            handler: ()=>invalid.raise('_invalid_parameter_noinfo', [], 0),
        },

        /** The handler, then the end regardless. */
        _invalid_parameter_noinfo_noreturn: {
            sig: 'void _invalid_parameter_noinfo_noreturn(void)',
            convention: 'cdecl',
            handler: ()=>{
                const after = invalid.raise('_invalid_parameter_noinfo_noreturn', [], 0);
                const end = ()=>crt._invoke_watson.handler([0, 0, 0, 0, 0]);
                return andThen(after, end);
            },
        },

        /** A debug build's report: the handler hears the details it was given. */
        _invalid_parameter: {
            sig: 'void _invalid_parameter(const wchar_t *expression, const wchar_t *function, '
                + 'const wchar_t *file, unsigned int line, uintptr_t reserved)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: args=>invalid.raise('_invalid_parameter', args, 0, args.slice(0, 5)),
        },

        /**
         * and the DLL's `_seh_filter_dll`: the start-up's filter around main,
         * which is msvcrt's `_XcptFilter` under the name the new runtime gave it.
         */
        _seh_filter_exe: crt._XcptFilter,
        _seh_filter_dll: crt._XcptFilter,

        /** msvcrt's under C names. */
        _set_new_mode: crt['?_set_new_mode@@YAHH@Z'],
        _query_new_mode: signed('int _query_new_mode(void)', crt['?_query_new_mode@@YAHXZ']),

        /** std::terminate under the name C callers link. */
        terminate: signed('void terminate(void)', crt['?terminate@@YAXXZ'] ?? crt.abort),

        /**
         * The
         * default text or binary mode, the variable `__p__fmode` points at.
         */
        _set_fmode: {
            sig: 'errno_t _set_fmode(int mode)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([mode])=>{
                // _O_TEXT, _O_BINARY and _O_WTEXT are the modes there are.
                if (![0x4000, 0x8000, 0x10000].includes(mode >>> 0))
                {
                    return fail(EINVAL);
                }
                guest.set32(crt.__p__fmode.handler([]), mode);
                return 0;
            },
        },
        _get_fmode: {
            sig: 'errno_t _get_fmode(int *mode)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (wholeAddress(out) === 0)
                {
                    return fail(EINVAL);
                }
                guest.set32(out, guest.u32(crt.__p__fmode.handler([])));
                return 0;
            },
        },

        ...longLongReadings(crt),

        /** The locale never changes here. */
        _lock_locales: { sig: 'void _lock_locales(void)', convention: 'cdecl', handler: ()=>0 },
        _unlock_locales: { sig: 'void _unlock_locales(void)', convention: 'cdecl', handler: ()=>0 },

        /**
         * The names of the locale's categories, LC_ALL to LC_TIME: none, for
         * the C locale, which a caller reads as "C".
         */
        ___lc_locale_name_func: {
            sig: 'wchar_t **___lc_locale_name_func(void)',
            convention: 'cdecl',
            handler: ()=>{
                localeNames ||= wholeAddress(crt.calloc.handler([6, pointer]));
                return localeNames;
            },
        },

        /** How many messages `_sys_errlist` holds. */
        __sys_nerr: {
            sig: 'int *__sys_nerr(void)',
            convention: 'cdecl',
            handler: ()=>{
                if (errorCount === 0)
                {
                    errorCount = wholeAddress(crt.malloc.handler([4]));
                    if (errorCount !== 0)
                    {
                        guest.set32(errorCount, SYSTEM_ERRORS);
                    }
                }
                return errorCount;
            },
        },

        /** `_tzname`, the zone's two names. */
        __tzname: crt.__p__tzname,

        /** msvcrt's under its C name. */
        _set_new_handler: crt['?_set_new_handler@@YAP6AHI@ZP6AHI@Z@Z'],

        ...host.commandLine ? {
            /** The line past the program's name. */
            _get_narrow_winmain_command_line: {
                sig: 'char *_get_narrow_winmain_command_line(void)',
                convention: 'cdecl',
                handler: ()=>pastProgramName(
                    /** @type {NonNullable<typeof host.commandLine>} */ (host.commandLine).narrow(),
                    1),
            },
            _get_wide_winmain_command_line: {
                sig: 'wchar_t *_get_wide_winmain_command_line(void)',
                convention: 'cdecl',
                handler: ()=>pastProgramName(
                    /** @type {NonNullable<typeof host.commandLine>} */ (host.commandLine).wide(),
                    2),
            },
        } : {},

        /**
         * The exe's callback for its thread-local destructors, which exit and
         * _cexit call first, as a TLS callback is called, with the process
         * detaching.
         */
        _register_thread_local_exe_atexit_callback: {
            sig: 'void _register_thread_local_exe_atexit_callback(_tls_callback_type callback)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([callback])=>{
                threadLocalExit = callback;
                return 0;
            },
        },
        exit: { ...crt.exit,
            handler: (/** @type {number[]} */ args)=>exitingThreadLocals(()=>
                crt.exit.handler(args)) },
        _cexit: { ...crt._cexit,
            handler: (/** @type {number[]} */ args)=>exitingThreadLocals(()=>
                crt._cexit.handler(args)) },

        __stdio_common_vfprintf_s: {
            sig: 'int __stdio_common_vfprintf_s(unsigned __int64 options, FILE *stream, '
                + 'const char *format, _locale_t locale, va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([options, , stream, format, , list])=>{
                if (wholeAddress(format) === 0)
                {
                    fail(EINVAL);
                    return -1;
                }
                return styled(options, ()=>crt.vfprintf.handler([stream, format, list]));
            },
        },

        __stdio_common_vswprintf_s: signed(
            'int __stdio_common_vswprintf_s(unsigned __int64 options, wchar_t *buffer, '
                + 'size_t size, const wchar_t *format, _locale_t locale, va_list args)',
            guestEntry(inGuestPrint.__stdio_common_vswprintf_s,
                PRINT_CODE.__stdio_common_vswprintf_s, printHost, {
                    tables: printTables,
                    /** @param {number[]} args */
                    handler: toldOf('__stdio_common_vswprintf_s', ([options, , buffer, size,
                        format, , list])=>styled(options, ()=>
                        crt.vswprintf_s.handler([buffer, size, format, list]))),
                })),


        __stdio_common_vsnwprintf_s: {
            sig: 'int __stdio_common_vsnwprintf_s(unsigned __int64 options, wchar_t *buffer, '
                + 'size_t size, size_t count, const wchar_t *format, _locale_t locale, '
                + 'va_list args)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([options, , buffer, size, count, format, , list])=>styled(options,
                ()=>crt._vsnwprintf_s.handler([buffer, size, count, format, list])),
        },

        /**
         * Where the stream keeps its buffer's start, its place in it and what
         * is left: the record's own fields, which say it holds nothing, so a
         * C++ stream on it reads and writes through the calls.
         */
        _get_stream_buffer_pointers: {
            sig: 'errno_t _get_stream_buffer_pointers(FILE *stream, char ***base, char ***ptr, '
                + 'int **count)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([stream, base, place, count])=>{
                if (wholeAddress(stream) === 0)
                {
                    return fail(EINVAL);
                }
                const at = wholeAddress(stream);
                [[base, at + 2 * pointer], [place, at], [count, at + fileLayout(pointer).cnt]]
                    .forEach(([out, field])=>{
                        if ((out >>> 0) !== 0)
                        {
                            guest.setPtr(out, field);
                        }
                    });
                return 0;
            },
        },

        /**
         * fread, refused with EINVAL for no buffer or no stream, and with
         * ERANGE, the buffer cleared, when it asks for more than the buffer
         * holds.
         */
        fread_s: {
            sig: 'size_t fread_s(void *buffer, size_t size, size_t elementSize, size_t count, '
                + 'FILE *stream)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([buffer, size, elementSize, count, stream])=>{
                const wanted = (elementSize >>> 0) * (count >>> 0);
                if (wanted === 0)
                {
                    return 0;
                }
                if (wholeAddress(buffer) === 0 || wholeAddress(stream) === 0)
                {
                    fail(EINVAL);
                    return 0;
                }
                if (wanted > (size >>> 0))
                {
                    guest.fill(buffer, 0, size >>> 0);
                    fail(ERANGE);
                    return 0;
                }
                return crt.fread.handler([buffer, elementSize, count, stream]);
            },
        },

        /**
         * The day and
         * month names `_Getdays` and `_Getmonths` list, wide.
         */
        _W_Getdays: widened('wchar_t *_W_Getdays(void)', crt._Getdays),
        _W_Getmonths: widened('wchar_t *_W_Getmonths(void)', crt._Getmonths),

        /** `_Gettnames`'s table, handed back to `_Wcsftime`. */
        _W_Gettnames: crt._Gettnames,

        /**
         * Wcsftime, the names the C
         *     locale's.
         */
        _Wcsftime: {
            sig: 'size_t _Wcsftime(wchar_t *buffer, size_t size, const wchar_t *format, '
                + 'const struct tm *time, void *names)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([buffer, size, format, time])=>
                (standardTime?.wcsftime ?? crt.wcsftime).handler([buffer, size, format, time]),
        },

        // What `_sopen`'s inline forms call: `_sopen_s` with the descriptor's place after the rest.
        ...Object.fromEntries([['_sopen_dispatch', 'char', '_sopen_s'],
            ['_wsopen_dispatch', 'wchar_t', '_wsopen_s']].map(([name, unit, open])=>[name,
            cdecl(`errno_t ${name}(const ${unit} *path, int oflag, int shflag, int pmode, int *fd, `
                + 'int secure)', ([path, oflag, shflag, pmode, fd, secure])=>{
                // Its check of the permissions is the secure forms' alone.
                return crt[open].handler([fd, path, oflag, shflag,
                    secure !== 0 ? pmode : pmode & S_PERMISSIONS]);
            })])),

        // strftime and its kin with C99's conversions, which msvcrt's refuse.
        ...standardTime ?? {},

        // strtod, atof and their kin reading C99's infinities, NaNs and
        // hexadecimal numbers, which msvcrt's read as nothing.
        .../** @type {any} */ (crt)[STANDARD_NUMBERS] ?? {},

        // std::exception's message and typeid's names, which msvcrt lacks.
        .../** @type {any} */ (crt)[UNIVERSAL_CXX] ?? {},
        // The thread's exception state, vcruntime's too.
        .../** @type {any} */ (crt)[UNIVERSAL_EH] ?? {},
        // Threads that hold their library; no routine to start in is refused.
        ...Object.fromEntries(Object.entries(/** @type {any} */ (crt)[UNIVERSAL_THREADS] ?? {})
            .map(([name, spec])=>[name, { ...spec, handler: (/** @type {number[]} */ args)=>{
                if (wholeAddress(args[name === '_beginthread' ? 0 : 2]) !== 0)
                {
                    return spec.handler(args);
                }
                fail(EINVAL);
                return name === '_beginthread' ? noThread(pointer) : 0;
            } }])),
    };

    // The `_o_`, `_l`, `_nolock` and long double names are the same entries
    // under a second name: a program reaching either reaches the same state.
    // Every export a call of this runtime, its handler hearing what its
    // functions refuse; the second names are the same wrapped entries.
    const named = addSecondNames(exports, UCRTBASE_SECOND_NAMES);
    return seam ? watchedExports(named, seam.watch, invalid) : named;
}
