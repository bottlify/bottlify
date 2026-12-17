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
 * the runtime does when COMSPEC names nothing it can run. `_spawnl` and
 * `_spawnv` start the image as CreateProcess does (kernel32's spawner): the
 * runtime's command line is the arguments joined by spaces, as it joins
 * them, and the mode decides what the caller gets -- the process handle for
 * `_P_NOWAIT`, zero for `_P_NOWAITO` and `_P_DETACH`, and for `_P_OVERLAY`
 * the caller ends. `_P_WAIT` waits for the child's exit code, which this
 * call cannot do while the caller is inside it: that mode fails as the
 * runtime fails when the image is not there, said once as a divergence.
 */

import { createRefusals } from '../common/refusal.js';
import { VARIADIC_SLOTS } from './scan.js';
import { EBADF, EINVAL, ENOENT } from './globals.js';
import { wholeAddress } from '../common/pointers.js';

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
 * @property {(named: string, line: string, flags: number) => any} [launch]
 *           Starts an image as CreateProcess does (kernel32's spawner):
 *           the record, with `handle` and `threadHandle` open on it, or null
 *           when the image is not there.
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

    const noInterpreter = refuse('system', {
        argBytes: 4,
        answer: 0xffffffff,
        lastError: ENOENT,
        why: 'there is no command interpreter to run a command with',
    });

    /**
     * `_popen`'s refusal, cdecl as the runtime's calls are: the caller takes
     * its arguments off the stack.
     *
     * @param {string} name
     */
    const noPipeTo = name=>({
        convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes: 8,
        handler: refuse(name, {
            argBytes: 8,
            answer: 0,
            lastError: ENOENT,
            why: 'there is no command interpreter to run a command with',
        }).handler,
    });

    const noWait = refuse('_spawnl', {
        argBytes: 8 + VARIADIC_SLOTS * 4,
        answer: 0xffffffff,
        lastError: ENOENT,
        why: '_P_WAIT: a child\'s exit code is not waited for inside the call',
    });

    /**
     * Starts `name` with `args` in `mode`, the arguments already checked.
     *
     * @param {number} mode @param {number} name @param {number[]} args  the
     *     string pointers, argv[0] first, up to the NULL
     */
    const spawn = (mode, name, args)=>{
        const { launch, guest } = host;
        if (mode === P_WAIT || !launch || !guest)
        {
            return noWait.handler();
        }
        /** @param {number} at */
        const text = at=>guest.cstr(wholeAddress(at), MOST_TEXT);
        const line = args.map(text).join(' ');
        const made = launch(text(name), line, 0);
        if (made === null)
        {
            host.errno(ENOENT);
            return 0xffffffff;
        }
        host.closeHandle?.(made.threadHandle);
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
         * void (*signal(int sig, void (*func)(int)))(int)
         *
         * The handler the signal had, and the one given kept for it. A
         * signal the runtime does not know, or one of the actions it keeps
         * for itself, is SIG_ERR and EINVAL.
         */
        signal: {
            convention: 'cdecl',
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([signal, action])=>{
                const number = signal | 0;
                const given = wholeAddress(action);
                if (!SIGNALS.has(number) || given === SIG_SGE || given === SIG_ACK)
                {
                    host.errno(EINVAL);
                    return SIG_ERR;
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
         * FILE *_popen(const char *command, const char *mode), and _wpopen
         *
         * Null with ENOENT, as `system` answers: the command interpreter
         * that would run the command and be piped to is not there.
         */
        _popen: {
            sig: 'FILE * _popen(const char *command, const char *mode)',
            ...noPipeTo('_popen'),
        },
        _wpopen: noPipeTo('_wpopen'),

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
         * A mode that is none, or no image named, is -1 and EINVAL, as the
         * runtime checks them; an image that is not there is -1 and ENOENT.
         */
        _spawnl: {
            sig: 'intptr_t _spawnl(int mode, const char *cmdname, const char *arg0, ..., NULL)',
            convention: 'cdecl',
            argBytes: 8 + VARIADIC_SLOTS * 4,
            /** @param {number[]} args */
            handler: ([mode, name, ...rest])=>{
                if ((mode >>> 0) >= SPAWN_MODES || wholeAddress(name) === 0)
                {
                    host.errno(EINVAL);
                    return 0xffffffff;
                }
                return spawn(mode >>> 0, name, untilNull(index=>rest[index] ?? 0, rest.length));
            },
        },

        /** _spawnl's answers, the arguments in an array rather than on the stack. */
        _spawnv: {
            sig: 'intptr_t _spawnv(int mode, const char *cmdname, const char *const *argv)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([mode, name, argv])=>{
                if ((mode >>> 0) >= SPAWN_MODES || wholeAddress(name) === 0)
                {
                    host.errno(EINVAL);
                    return 0xffffffff;
                }
                const { guest } = host;
                const list = wholeAddress(argv) === 0 || !guest ? []
                    : untilNull(index=>guest.ptr(wholeAddress(argv) + index * guest.pointerSize),
                        MOST_ARGUMENTS);
                return spawn(mode >>> 0, name, list);
            },
        },
    };
    /**
     * intptr_t _execv(const char *cmdname, const char *const *argv): the
     * image run in the caller's place, as _spawnv's _P_OVERLAY.
     */
    const execv = {
        sig: 'intptr_t _execv(const char *cmdname, const char *const *argv)',
        convention: 'cdecl',
        /** @param {number[]} args */
        handler: ([name, argv])=>table._spawnv.handler([P_OVERLAY, name, argv]),
    };
    return {
        ...table,
        // The PATH forms. The image is resolved as CreateProcess resolves
        // the name; the runtime's own walk of PATH's directories is not made.
        _spawnlp: table._spawnl,
        _spawnvp: table._spawnv,
        _execv: execv,
        _execvp: execv,
        // int _wsystem(const wchar_t *command): `system`'s answers.
        _wsystem: table.system,
    };
}
