/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
import { wholeAddress } from '../common/pointers.js';
import { afterWait } from '../after-wait.js';

/**
 * The kernel32 surface a console program needs to say something and exit.
 *
 * Each function is described by the contract the guest compiled against - its
 * stack footprint and return convention - rather than by what our one fixture
 * happens to call, because the guest pops those bytes itself on return and a
 * wrong count corrupts the stack silently.
 */

/** Values GetStdHandle is asked for. */
const STD_INPUT_HANDLE = -10;
const STD_OUTPUT_HANDLE = -11;
const STD_ERROR_HANDLE = -12;

/** Handles we hand out. Opaque to the guest; only ever compared, never dereferenced. */
export const HANDLE_STDIN = 1;
export const HANDLE_STDOUT = 2;
export const HANDLE_STDERR = 3;

/**
 * @typedef {Object} ConsoleHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {(handle: number, text: string) => void} write   Where guest output goes.
 * @property {(code: number) => void} exit                    Ends the process.
 * @property {() => any} park                 Stops the caller; returns the parked token.
 * @property {(code: number) => any} [end]
 *           Ends the process as ExitProcess does, telling the libraries first;
 *           answers what the call answers. Absent, `exit` and `park` stand in.
 * @property {(text: number) => any} [messageBox]
 *           Shows the ANSI text at that address in a system-modal box and
 *           answers once it is dismissed.
 * @property {{ input?: number, output?: number, error?: number }} [standardHandles]
 *           The pipe ends a parent's STARTUPINFO made this process's standard
 *           handles, under the numbers it inherited them by.
 */

/**
 * Builds the function table: name -> { sig, handler }.
 *
 * Both are stdcall, which is the bridge's default, so neither says so.
 *
 * Writing is not here. A standard handle and a file are written through the same
 * entry point, so it belongs with the one that knows about files -- two
 * WriteFiles would mean whichever was spread last silently won.
 *
 * @param {ConsoleHost} host
 */
export function createConsoleFunctions(host){
    const andThen = afterWait(host);
    /**
     * Where a standard handle has been pointed, when a program has moved one.
     *
     * A C runtime redirects its own streams during startup -- freopen on stdout
     * is the ordinary case -- and then expects GetStdHandle to report what it
     * set. Keeping the two in one place is what makes that true; a SetStdHandle
     * that recorded nothing would leave every later write going to the original
     * destination while the program believed otherwise.
     *
     * @type {Map<number, number>}
     */
    const redirected = new Map();

    const given = host.standardHandles ?? {};
    /** @param {number} which @returns {number} the default for a standard handle */
    const standard = which=>{
        switch (which | 0){
            case STD_INPUT_HANDLE:
                return given.input ?? HANDLE_STDIN;
            case STD_OUTPUT_HANDLE:
                return given.output ?? HANDLE_STDOUT;
            case STD_ERROR_HANDLE:
                return given.error ?? HANDLE_STDERR;
            default:
                return 0xffffffff; // INVALID_HANDLE_VALUE
        }
    };

    const table = {
        GetStdHandle: {
            sig: 'HANDLE GetStdHandle(DWORD nStdHandle)',
            /** @param {number[]} args */
            handler: ([nStdHandle])=>
                redirected.get(nStdHandle | 0) ?? standard(nStdHandle),
        },

        /**
         * Records the redirection and closes nothing. Windows does not close the
         * handle being replaced either -- the caller owns both and usually keeps
         * the old one to put back.
         */
        SetStdHandle: {
            sig: 'BOOL SetStdHandle(DWORD nStdHandle, HANDLE hHandle)',
            /** @param {number[]} args */
            handler: ([which, handle])=>{
                if (standard(which) === 0xffffffff)
                {
                    return 0;
                }
                redirected.set(which | 0, handle >>> 0);
                return 1;
            },
        },

        /** Does not return */
        ExitProcess: {
            sig: 'VOID ExitProcess(UINT uExitCode)',
            /** @param {number[]} args */
            handler: ([code])=>{
                if (host.end)
                {
                    return host.end(code >>> 0);
                }
                host.exit(code >>> 0);
                // It does not return, so there is no value to return: the stub's
                // own `ret` is redirected to the park loop instead.
                return host.park();
            },
        },

        /**
         * Does not return
         *
         * The message in a box, then the end of the process as ExitProcess(0)
         * ends it: what Windows does once the box it raises is dismissed.
         */
        FatalAppExitA: {
            sig: 'VOID FatalAppExitA(UINT uAction, LPCSTR lpMessageText)',
            /** @param {number[]} args */
            handler: ([, text])=>{
                const shown = host.messageBox?.(wholeAddress(text));
                const end = ()=>table.ExitProcess.handler([0]);
                return andThen(shown, end);
            },
        },
    };
    return table;
}
