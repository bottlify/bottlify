/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The console *device*: what a program asks about the standard handles beyond
 * reading and writing them.
 *
 * There is no console here, and the shape of that absence is chosen rather than
 * accidental. The standard handles exist and accept bytes -- WriteFile through
 * them reaches the log -- so this build looks exactly like a program whose
 * output was redirected to a file: a real, ordinary Windows configuration that
 * every C runtime already knows how to handle.
 *
 * That is why GetConsoleMode fails. A runtime calls it to decide whether to
 * line-buffer, and a game calls it to find out whether it was launched from a
 * console with a debugger attached. Answering yes changes both of those, and it
 * would be a claim about a console nobody can type into.
 *
 * Reading is the other half of the same answer: console input is read as
 * Windows answers a process with no console, an invalid handle. A success with
 * nothing read is what no console gives: a reader that loops until its bytes
 * come, expecting the read to block, spun on it for ever.
 */

import { decodeAnsi } from './locale.js';
import { createRefusals } from '../common/refusal.js';
import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/** Codes this surface reports. */
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;

/** The code page a console would report. Ours matches the ANSI one. */
const CONSOLE_CODE_PAGE = 1252;

/**
 * @typedef {Object} ConsoleIoHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(handle: number, text: string) => void} write  Where output goes.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {ConsoleIoHost} host
 */
export function createConsoleIoFunctions(host){
    const { guest } = host;
    /** @param {number} address @param {number} value */
    const writeDwordIf = (address, value)=>{
        if (address !== 0)
        {
            guest.setBytes(address, new Uint8Array([
                value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
            ]));
        }
    };

    /** @param {number} code @param {number} [result] */
    const fail = (code, result = 0)=>{
        host.setLastError(code);
        return result;
    };

    /**
     * The text of a write, however it was spelled. Both forms take a character
     * count rather than a byte count, so the wide one reads twice the bytes for
     * the same number -- reading the count as bytes truncates every wide write
     * to half its length. The ANSI form is in the page the console reports.
     *
     * @param {number} buffer @param {number} count @param {boolean} isWide
     */
    const textOf = (buffer, count, isWide)=>{
        const bytes = guest.snapshot(buffer, count * (isWide ? 2 : 1));
        if (!isWide)
        {
            return decodeAnsi(bytes);
        }
        let text = '';
        for (let at = 0; at < count; at++)
        {
            text += String.fromCharCode(bytes[at * 2] | bytes[at * 2 + 1] << 8);
        }
        return text;
    };

    /**
     * Both WriteConsole forms.
     *
     * These succeed, where GetConsoleMode fails, and the two are not in
     * conflict: whether a handle is a console and whether it will take bytes
     * are different questions, and this one is already answered yes by
     * WriteFile through the same handle. Refusing the same bytes through a
     * second entry point would drop what a program chose to say.
     *
     * @param {number[]} args @param {boolean} isWide
     */
    const writeConsole = ([handle, buffer, count, written], isWide)=>{
        if (buffer === 0)
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        const characters = count >>> 0;
        if (characters > 0)
        {
            host.write(handle >>> 0, textOf(wholeAddress(buffer), characters, isWide));
        }
        writeDwordIf(written >>> 0, characters);
        return 1;
    };

    /**
     * Both ReadConsole forms, both ReadConsoleInput forms and the peek: no
     * console's input to read, nothing said to be read.
     *
     * @param {number} read  Where the count of what was read goes.
     */
    const readNothing = read=>{
        writeDwordIf(read >>> 0, 0);
        return fail(ERROR_INVALID_HANDLE);
    };

    const refuse = createRefusals(host);
    /**
     * A call on the console's screen buffer or its input queue, which no
     * handle here is: refused as Windows refuses a handle that is not one.
     *
     * @param {string} name @param {number} argBytes
     */
    const noConsole = (name, argBytes)=>refuse(name, {
        argBytes, lastError: ERROR_INVALID_HANDLE,
        why: 'no handle is a console here; the standard handles are redirected streams',
    });

    return {
        GetConsoleCP: { sig: 'UINT GetConsoleCP(VOID)', handler: ()=>CONSOLE_CODE_PAGE },

        GetConsoleOutputCP: {
            sig: 'UINT GetConsoleOutputCP(VOID)',
            handler: ()=>CONSOLE_CODE_PAGE,
        },

        /**
         * Always fails, and the failure is the answer -- see the note at the
         * top. The mode is left untouched: a caller that ignores the return
         * value and reads its variable anyway finds what it put there, not a
         * mode this build invented.
         */
        GetConsoleMode: {
            sig: 'BOOL GetConsoleMode(HANDLE hConsoleHandle, LPDWORD lpMode)',
            handler: ()=>fail(ERROR_INVALID_HANDLE),
        },

        SetConsoleMode: {
            sig: 'BOOL SetConsoleMode(HANDLE hConsoleHandle, DWORD dwMode)',
            handler: ()=>fail(ERROR_INVALID_HANDLE),
        },

        /**
         * No handle is a console's screen buffer, for the reason GetConsoleMode
         * fails.
         */
        GetConsoleScreenBufferInfo: {
            sig: 'BOOL GetConsoleScreenBufferInfo(HANDLE, PCONSOLE_SCREEN_BUFFER_INFO)',
            handler: ()=>fail(ERROR_INVALID_HANDLE),
        },

        /** BOOL SetConsoleCursorPosition(HANDLE, COORD), the COORD by value: the same. */
        SetConsoleCursorPosition: {
            sig: 'BOOL SetConsoleCursorPosition(HANDLE, COORD)',
            handler: ()=>fail(ERROR_INVALID_HANDLE),
        },

        /**
         * BOOL SetConsoleCP(UINT wCodePageID) and SetConsoleOutputCP: the one
         * page there is is taken, any other refused.
         */
        SetConsoleCP: {
            sig: 'BOOL SetConsoleCP(UINT wCodePageID)',
            /** @param {number[]} args */
            handler: ([page])=>((page >>> 0) === CONSOLE_CODE_PAGE ? 1
                : fail(ERROR_INVALID_PARAMETER)),
        },
        SetConsoleOutputCP: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([page])=>((page >>> 0) === CONSOLE_CODE_PAGE ? 1
                : fail(ERROR_INVALID_PARAMETER)),
        },

        /**
         * There is no console
         * to make, and none to leave -- leaving it is what the process already
         * has done, so that succeeds.
         */
        AllocConsole: {
            sig: 'BOOL AllocConsole(void)',
            handler: ()=>{
                host.divergence?.('AllocConsole', 'refused: there is no console to make, '
                    + 'and output stays where the standard handles send it');
                return fail(ERROR_ACCESS_DENIED);
            },
        },
        FreeConsole: { argBytes: 0, handler: ()=>1 },

        /**
         * No process here has a
         * console, so there is none to attach to -- ERROR_INVALID_HANDLE, what
         * Windows answers for a parent started without one. A GUI program
         * asks with ATTACH_PARENT_PROCESS to print to the shell it came from
         * and carries on without.
         */
        AttachConsole: {
            sig: 'BOOL AttachConsole(DWORD dwProcessId)',
            handler: ()=>fail(ERROR_INVALID_HANDLE),
        },

        /** There is no console, so no window of one */
        GetConsoleWindow: { sig: 'HWND GetConsoleWindow(void)', handler: ()=>0 },

        /**
         * Accepted and remembered by nobody. The handler runs on Ctrl+C, a
         * close request or a logoff, and none of those three can reach this
         * process; a program installs one defensively and never hears from it,
         * which is exactly what happens here.
         */
        SetConsoleCtrlHandler: {
            sig: 'BOOL SetConsoleCtrlHandler(PHANDLER_ROUTINE HandlerRoutine, BOOL Add)',
            handler: ()=>1,
        },

        WriteConsoleA: {
            sig: 'BOOL WriteConsoleA(HANDLE, const VOID *, DWORD, LPDWORD, LPVOID)',
            /** @param {number[]} args */
            handler: args=>writeConsole(args, false),
        },

        WriteConsoleW: {
            sig: 'BOOL WriteConsoleW(HANDLE, const VOID *, DWORD, LPDWORD, LPVOID)',
            /** @param {number[]} args */
            handler: args=>writeConsole(args, true),
        },

        ReadConsoleA: {
            sig: 'BOOL ReadConsoleA(HANDLE, LPVOID, DWORD, LPDWORD, LPVOID)',
            /** @param {number[]} args */
            handler: ([, , , read])=>readNothing(read),
        },

        ReadConsoleW: {
            sig: 'BOOL ReadConsoleW(HANDLE, LPVOID, DWORD, LPDWORD, LPVOID)',
            /** @param {number[]} args */
            handler: ([, , , read])=>readNothing(read),
        },

        /** No console's queue to read (`readNothing`). */
        ReadConsoleInputA: {
            sig: 'BOOL ReadConsoleInputA(HANDLE, PINPUT_RECORD, DWORD, LPDWORD)',
            /** @param {number[]} args */
            handler: ([, , , read])=>readNothing(read),
        },

        ReadConsoleInputW: {
            sig: 'BOOL ReadConsoleInputW(HANDLE, PINPUT_RECORD, DWORD, LPDWORD)',
            /** @param {number[]} args */
            handler: ([, , , read])=>readNothing(read),
        },

        PeekConsoleInputA: {
            sig: 'BOOL PeekConsoleInputA(HANDLE, PINPUT_RECORD, DWORD, LPDWORD)',
            /** @param {number[]} args */
            handler: ([, , , read])=>readNothing(read),
        },

        /** No console's queue to flush, as the reads above find none. */
        FlushConsoleInputBuffer: signed(
            'BOOL FlushConsoleInputBuffer(HANDLE hConsoleInput)',
            noConsole('FlushConsoleInputBuffer', 4)),

        /**
         * Refused: records put in a queue no read ever returns would be lost
         * while the caller believed them delivered.
         */
        WriteConsoleInputA: signed(
            'BOOL WriteConsoleInputA(HANDLE, const INPUT_RECORD *, '
                + 'DWORD, LPDWORD)',
            noConsole('WriteConsoleInputA', 16)),
        WriteConsoleInputW: signed(
            'BOOL WriteConsoleInputW(HANDLE, const INPUT_RECORD *, '
                + 'DWORD, LPDWORD)',
            noConsole('WriteConsoleInputW', 16)),

        /**
         * The screen buffer's own calls, refused as GetConsoleScreenBufferInfo
         * is: BOOL ReadConsoleOutputCharacterA/W(HANDLE, LPSTR, DWORD, COORD,
         * LPDWORD), BOOL SetConsoleScreenBufferSize(HANDLE, COORD), BOOL
         * SetConsoleTextAttribute(HANDLE, WORD), BOOL SetConsoleWindowInfo(
         * HANDLE, BOOL, const SMALL_RECT *) and COORD
         * GetLargestConsoleWindowSize(HANDLE), whose failure is the COORD
         * {0, 0} in EAX. A COORD by value is one stack slot.
         */
        ReadConsoleOutputCharacterA: noConsole('ReadConsoleOutputCharacterA', 20),
        ReadConsoleOutputCharacterW: noConsole('ReadConsoleOutputCharacterW', 20),
        SetConsoleScreenBufferSize: noConsole('SetConsoleScreenBufferSize', 8),
        SetConsoleTextAttribute: noConsole('SetConsoleTextAttribute', 8),
        SetConsoleWindowInfo: noConsole('SetConsoleWindowInfo', 12),
        GetLargestConsoleWindowSize: noConsole('GetLargestConsoleWindowSize', 4),

        /**
         * BOOL SetConsoleTitleA/W(LPCSTR lpConsoleTitle), DWORD GetConsoleTitleA/W(
         * LPSTR lpConsoleTitle, DWORD nSize) -- a length, zero when it fails -- and BOOL
         * WriteConsoleOutputCharacterA/W(HANDLE, LPCSTR, DWORD, COORD, LPDWORD):
         * refused as a process with no console of its own is refused.
         */
        SetConsoleTitleA: signed(
            'BOOL SetConsoleTitleA(LPCSTR lpConsoleTitle)',
            noConsole('SetConsoleTitleA', 4)),
        SetConsoleTitleW: signed(
            'BOOL SetConsoleTitleW(LPCSTR lpConsoleTitle)',
            noConsole('SetConsoleTitleW', 4)),
        GetConsoleTitleA: noConsole('GetConsoleTitleA', 8),
        GetConsoleTitleW: noConsole('GetConsoleTitleW', 8),
        WriteConsoleOutputCharacterA: noConsole('WriteConsoleOutputCharacterA', 20),
        WriteConsoleOutputCharacterW: noConsole('WriteConsoleOutputCharacterW', 20),

        /**
         * The rest of the screen buffer's calls, refused as the ones above
         * are: BOOL Read/WriteConsoleOutputA/W(HANDLE, PCHAR_INFO, COORD,
         * COORD, PSMALL_RECT), BOOL Get/SetConsoleCursorInfo(HANDLE,
         * PCONSOLE_CURSOR_INFO) and BOOL SetConsoleActiveScreenBuffer(HANDLE).
         */
        ReadConsoleOutputA: noConsole('ReadConsoleOutputA', 20),
        ReadConsoleOutputW: noConsole('ReadConsoleOutputW', 20),
        WriteConsoleOutputA: noConsole('WriteConsoleOutputA', 20),
        WriteConsoleOutputW: noConsole('WriteConsoleOutputW', 20),
        GetConsoleCursorInfo: noConsole('GetConsoleCursorInfo', 8),
        SetConsoleCursorInfo: noConsole('SetConsoleCursorInfo', 8),
        SetConsoleActiveScreenBuffer: noConsole('SetConsoleActiveScreenBuffer', 4),

        /**
         * A process with no
         * console has no group to signal and no display mode to report.
         */
        GenerateConsoleCtrlEvent: signed(
            'BOOL GenerateConsoleCtrlEvent(DWORD dwCtrlEvent, '
                + 'DWORD dwProcessGroupId)',
            noConsole('GenerateConsoleCtrlEvent', 8)),
        GetConsoleDisplayMode: signed(
            'BOOL GetConsoleDisplayMode(LPDWORD lpModeFlags)',
            noConsole('GetConsoleDisplayMode', 4)),

        /**
         * BOOL GetNumberOfConsoleInputEvents(HANDLE, LPDWORD lpcNumberOfEvents):
         * no console's queue to count.
         */
        GetNumberOfConsoleInputEvents: signed(
            'BOOL GetNumberOfConsoleInputEvents(HANDLE, '
                + 'LPDWORD lpcNumberOfEvents)',
            noConsole('GetNumberOfConsoleInputEvents', 8)),
    };
}
