/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's process calls: the signal table, and the two ways a C
 * program starts another one -- a command through the interpreter, and an
 * image with its arguments.
 *
 * There is no command interpreter on this machine, so `system` answers as
 * the runtime does when COMSPEC names nothing it can run. The `_spawn` and
 * `_exec` families start the image as CreateProcess does (kernel32's spawner):
 * the runtime's command line is the arguments joined by spaces, as it joins
 * them, and the mode decides what the caller gets -- the child's exit code
 * once it ended for `_P_WAIT`, the process handle for `_P_NOWAIT`, zero for
 * `_P_NOWAITO` and `_P_DETACH`, and for `_P_OVERLAY`, which is what `_exec`
 * asks, the caller ends.
 */

import { createRefusals } from '../common/refusal.js';
import { cdecl, variadic, VARIADIC_SLOTS } from './cdecl.js';
import { EBADF, ECHILD, EINVAL, ENOENT } from './globals.js';
import { lowDword, wholeAddress } from '../common/pointers.js';

/** The signals msvcrt.dll keeps a handler for; any other number is EINVAL. */
const SIGNALS = new Set([
    2, // SIGINT
    4, // SIGILL
    8, // SIGFPE
    11, // SIGSEGV
    15, // SIGTERM
    21, // SIGBREAK
    22, // SIGABRT
]);

/** What signal answers when it refuses. */
const SIG_ERR = 0xffffffff;
/** The two actions <signal.h> reserves for the runtime's own use, refused from a program. */
const SIG_SGE = 3;
const SIG_ACK = 4;
/** SIG_IGN: the signal is dropped. */
const SIG_IGN = 1;
/** What a signal's default action exits with, as _exit(3) in the runtime. */
const DEFAULT_ACTION_EXIT = 3;
/** The code a raised SIGFPE's handler is given as its second argument: _FPE_EXPLICITGEN. */
const FPE_EXPLICITGEN = 0x8c;
const SIGFPE = 8;
/** The signals an exception is raised as: SIGILL, SIGFPE and SIGSEGV. */
const EXCEPTION_SIGNALS = new Set([4, 8, 11]);

/** _spawn's modes: _P_WAIT, _P_NOWAIT, _P_OVERLAY, _P_NOWAITO, _P_DETACH. */
const SPAWN_MODES = 5;
const P_WAIT = 0;
const P_NOWAIT = 1;
const P_OVERLAY = 2;
/** The most argument strings read off a list with no NULL in reach. */
const MOST_ARGUMENTS = 1024;

/** The most of a string an argument is read to: a command line's own most. */
const MOST_TEXT = 32767;

/**
 * @typedef {Object} ProcessHost
 * @property {(code: number) => void} errno
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(entry: number, args: number[], thread?: any) => Promise<number>} [callGuest]
 *           Runs the handler a program set, for raise.
 * @property {(teb: number) => number} [exceptionCell]
 * @property {() => any} [currentThread]
 * @property {(code: number) => any} [exitProcess]
 *           Ends the process, for the default action raise takes.
 * @property {(named: string, line: string, environment: Record<string, string> | null) => any}
 *           [launch]  Starts an image as CreateProcess does (kernel32's
 *           spawner), with the environment given or this process's: the
 *           record, with `handle` and `threadHandle` open on it, or null when
 *           the image is not there.
 * @property {(child: any) => Promise<number>} [ended]  A record's exit code, once it ended.
 * @property {(handle: number) => any} [child]  The record a process handle is of, or null.
 * @property {(handle: number) => void} [closeHandle]
 * @property {import('../common/guest.js').Guest} [guest]  The process's memory at
 *           its pointer width: an argv's pointers and `_pxcptinfoptrs`'s are
 *           eight bytes in a 64-bit process. Absent, no image is started and
 *           no cell is made.
 * @property {(bytes: number) => number} [allocate]
 */

/**
 * @param {ProcessHost} host
 */
export function createProcessFunctions(host){
    /**
     * The handler each signal has, SIG_DFL (zero) until one is set.
     *
     * @type {Map<number, number>}
     */
    const handlers = new Map();

    const refuse = createRefusals({ setLastError: host.errno, divergence: host.divergence });

    const noInterpreter = refuse('int system(const char *command)', {
        answer: 0xffffffff,
        lastError: ENOENT,
        why: 'there is no command interpreter to run a command with',
    });

    /**
     * `_popen`'s refusal, cdecl as the runtime's calls are: the caller takes
     * its arguments off the stack.
     *
     * @param {string} sig
     */
    const noPipeTo = sig=>cdecl(sig, refuse(sig, {
        lastError: ENOENT,
        why: 'there is no command interpreter to run a command with',
    }).handler);

    /** -1, whole at the pointer's width: an intptr_t. */
    const none = host.guest?.pointerSize === 8 ? 0xffffffffffffffffn : 0xffffffff;

    /** @param {number} code */
    const failed = code=>{
        host.errno(code);
        return none;
    };

    /**
     * A child's exit code, an int, once it ended; its handle closed.
     *
     * @param {any} made
     */
    const waited = async made=>{
        const code = await /** @type {NonNullable<ProcessHost['ended']>} */ (host.ended)(made);
        host.closeHandle?.(made.handle);
        return none === 0xffffffff ? code : BigInt.asUintN(64, BigInt(code | 0));
    };

    /**
     * Starts `name` with `args` in `mode`, the arguments already checked.
     *
     * @param {number} mode @param {string} name @param {string[]} args  argv, its [0] first
     * @param {Record<string, string> | null} environment
     */
    const spawn = (mode, name, args, environment)=>{
        const made = host.launch?.(name, args.join(' '), environment) ?? null;
        if (made === null)
        {
            return failed(ENOENT);
        }
        host.closeHandle?.(made.threadHandle);
        if (mode === P_WAIT)
        {
            return waited(made);
        }
        if (mode === P_OVERLAY)
        {
            host.closeHandle?.(made.handle);
            if (!host.exitProcess)
            {
                throw new Error('_spawn: cannot end the process for _P_OVERLAY');
            }
            return host.exitProcess(0);
        }
        if (mode === P_NOWAIT)
        {
            return made.handle >>> 0;
        }
        host.closeHandle?.(made.handle);
        return 0;
    };

    /**
     * The pointers from `at` up to the first NULL, each read by `read`.
     *
     * @param {(index: number) => number} read
     * @param {number} most
     */
    const untilNull = (read, most)=>{
        /** @type {number[]} */
        const found = [];
        for (let index = 0; index < most; index++)
        {
            const value = wholeAddress(read(index));
            if (value === 0)
            {
                break;
            }
            found.push(value);
        }
        return found;
    };

    // Standalone hosts without managed thread blocks retain the old
    // allocator contract. A process with a TEB needs no second index.
    /** @type {Map<any, number> | undefined} */
    let pointerCells;
    /** @param {any} thread */
    const exceptionPointers = thread=>{
        if (thread && host.exceptionCell)
        {
            return thread.tebAddress ? host.exceptionCell(thread.tebAddress) : 0;
        }
        let cell = pointerCells?.get(thread) ?? 0;
        if (!cell && host.allocate && host.guest)
        {
            cell = host.allocate(host.guest.pointerSize);
            if (cell)
            {
                host.guest.setPtr(cell, 0);
                (pointerCells ??= new Map()).set(thread, cell);
            }
        }
        return cell;
    };

    const table = {
        /**
         * Where the calling thread's runtime keeps the EXCEPTION_POINTERS of
         * the exception a signal handler was called for: null until one is.
         */
        __pxcptinfoptrs: {
            sig: 'void **__pxcptinfoptrs(void)',
            convention: 'cdecl',
            handler: ()=>exceptionPointers(host.currentThread?.() ?? null),
        },

        /**
         * The handler the signal had, and the one given kept for it. A
         * signal the runtime does not know, or one of the actions it keeps
         * for itself, is SIG_ERR and EINVAL.
         */
        signal: {
            sig: '_crt_signal_t signal(int sig, void (*func)(int))',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([signal, action])=>{
                const number = signal | 0;
                const given = wholeAddress(action);
                if (!SIGNALS.has(number) || given === SIG_SGE || given === SIG_ACK)
                {
                    host.errno(EINVAL);
                    // A pointer of -1, whole at the process's width.
                    return host.guest?.pointerSize === 8 ? BigInt.asUintN(64, -1n) : SIG_ERR;
                }
                const previous = handlers.get(number) ?? 0;
                handlers.set(number, given);
                return wholeAddress(previous);
            },
        },

        /**
         * A signal the runtime does not know is -1 and EINVAL. SIG_IGN drops
         * it; SIG_DFL ends the process with exit code 3, the runtime's default
         * action; a handler the program set is put back to SIG_DFL first and
         * then called with the signal (SIGFPE also with _FPE_EXPLICITGEN), as
         * the runtime does, and raise answers zero once it returns.
         */
        raise: {
            sig: 'int raise(int sig)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: async([signal])=>{
                const number = signal | 0;
                if (!SIGNALS.has(number))
                {
                    host.errno(EINVAL);
                    return 0xffffffff;
                }
                const action = handlers.get(number) ?? 0;
                if (action === SIG_IGN)
                    return 0;
                if (action === 0)
                {
                    if (!host.exitProcess)
                        throw new Error('raise: cannot end the process for a default action');
                    return host.exitProcess(DEFAULT_ACTION_EXIT);
                }
                if (!host.callGuest)
                    throw new Error('raise: no way into guest code to run a signal handler');
                handlers.set(number, 0);
                const args = number === SIGFPE ? [number, FPE_EXPLICITGEN] : [number];
                // A signal an exception raises sees no exception's pointers
                // while its handler runs: there was none, raise is a call.
                const thread = host.currentThread?.() ?? null;
                const teb = thread?.tebAddress;
                const pointers = EXCEPTION_SIGNALS.has(number) ? exceptionPointers(thread) : 0;
                const { guest } = host;
                const kept = pointers === 0 || !guest ? 0 : guest.ptr(pointers);
                if (pointers !== 0)
                {
                    guest?.setPtr(pointers, 0);
                }
                try
                {
                    await host.callGuest(action, args, thread);
                }
                finally
                {
                    // After suspension the old block may have gone to a new thread.
                    if (pointers !== 0 && thread?.tebAddress === teb)
                    {
                        guest?.setPtr(pointers, kept);
                    }
                }
                return 0;
            },
        },

        /**
         * NULL asks whether an interpreter is there: zero, none is. Any
         * command is -1 with ENOENT, the runtime's answer when the
         * interpreter cannot be found.
         */
        system: {
            sig: 'int system(const char *command)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([command])=>(wholeAddress(command) === 0 ? 0 : noInterpreter.handler()),
        },

        /**
         * Null with ENOENT, as `system` answers: the command interpreter
         * that would run the command and be piped to is not there.
         */
        _popen: noPipeTo('FILE *_popen(const char *command, const char *mode)'),
        _wpopen: noPipeTo('FILE *_wpopen(const wchar_t *command, const wchar_t *mode)'),

        /**
         * -1 with EBADF for a stream `_popen` did not open, which, with no
         * stream ever opened by it, is every one.
         */
        _pclose: {
            sig: 'int _pclose(FILE *stream)',
            convention: 'cdecl',
            handler: ()=>{
                host.errno?.(EBADF);
                return 0xffffffff;
            },
        },

        /**
         * Waits for a process by its handle, which is closed: its exit code into `*termstat`, the
         * handle the answer. -1 and ECHILD for a handle of no process.
         */
        _cwait: cdecl('intptr_t _cwait(int *termstat, intptr_t procHandle, int action)',
            ([status, handle])=>{
                const process = lowDword(handle) >>> 0;
                const made = host.child?.(process) ?? null;
                if (!made || !host.ended)
                {
                    return failed(ECHILD);
                }
                return host.ended(made).then(code=>{
                    if (wholeAddress(status) !== 0)
                    {
                        host.guest?.set32(wholeAddress(status), code);
                    }
                    host.closeHandle?.(process);
                    return process;
                });
            }, -1),
    };
    const { guest } = host;
    /** How each width reads a string, and what its prototypes call a character. */
    const WIDTHS = guest ? [
        { prefix: '_', type: 'char', read: (/** @type {number} */ at)=>guest.cstr(at, MOST_TEXT) },
        { prefix: '_w', type: 'wchar_t',
            read: (/** @type {number} */ at)=>guest.wstr(at, MOST_TEXT * 2) },
    ] : [];

    /**
     * One of the family: `l` has the arguments on the stack up to a NULL, `v` in an array; `p`
     * searches the PATH, which finding an image as CreateProcess does stands for; `e` has the
     * child's environment after them. A mode that is none, or no image named, is -1 and EINVAL.
     *
     * @param {(typeof WIDTHS)[number]} width @param {'spawn' | 'exec'} verb @param {string} form
     */
    const member = ({ prefix, type, read }, verb, form)=>{
        const name = `${prefix}${verb}${form}`;
        const spawns = verb === 'spawn';
        const listed = form[0] === 'l';
        const given = form.endsWith('e');
        /** @param {number} mode @param {number} image @param {number[]} args @param {number} at */
        const start = (mode, image, args, at)=>{
            if ((mode >>> 0) >= SPAWN_MODES || wholeAddress(image) === 0)
            {
                return failed(EINVAL);
            }
            const variables = wholeAddress(at) === 0 ? null : Object.fromEntries(
                pointersAt(at).map(each=>read(each)).map(text=>{
                    // A name may begin with `=`: a drive's own directory.
                    const cut = text.indexOf('=', 1);
                    return [text.slice(0, cut), text.slice(cut + 1)];
                }));
            return spawn(mode >>> 0, read(wholeAddress(image)), args.map(each=>read(each)),
                variables);
        };
        const head = `intptr_t ${name}(${spawns ? 'int mode, ' : ''}const ${type} *cmdname, const `
            + type;
        const split = (/** @type {number[]} */ args)=>(spawns ? args : [P_OVERLAY, ...args]);
        if (!listed)
        {
            const last = given ? `, const ${type} *const *envp` : '';
            return [name, cdecl(`${head} *const *argv${last})`,
                args=>{
                    const [mode, image, argv, envp = 0] = split(args);
                    return start(mode, image, pointersAt(argv), envp);
                }, -1)];
        }
        return [name, { ...variadic(`${head} *arg0, ...)`, (args, rest)=>{
            const [mode, image, first] = split(args);
            const list = untilNull(index=>(index === 0 ? first : rest.pointer(index - 1)),
                VARIADIC_SLOTS);
            // The environment is past the NULL the arguments end in.
            return start(mode, image, list, given ? rest.pointer(list.length) : 0);
        }, VARIADIC_SLOTS - 1), noRoom: -1 }];
    };
    /** An array of pointers up to its NULL. @param {number} at */
    const pointersAt = at=>{
        /** @type {number[]} */
        const found = [];
        const from = wholeAddress(at);
        if (from !== 0 && guest)
        {
            let value = guest.ptr(from);
            while (value !== 0 && found.length < MOST_ARGUMENTS)
            {
                found.push(value);
                value = guest.ptr(from + found.length * guest.pointerSize);
            }
        }
        return found;
    };

    return {
        ...table,
        ...Object.fromEntries(WIDTHS.flatMap(width=>
            /** @type {const} */ (['spawn', 'exec']).flatMap(verb=>
                ['l', 'le', 'lp', 'lpe', 'v', 've', 'vp', 'vpe'].map(form=>
                    member(width, verb, form))))),
        // int _wsystem(const wchar_t *command): `system`'s answers.
        _wsystem: table.system,
    };
}
