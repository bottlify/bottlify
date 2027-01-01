/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * errno and _doserrno through their functions, and what an errno says.
 *
 * The messages are the runtime's own, at the numbers its errno.h gives them
 * -- a program shows them to a user, compares them, or measures a buffer for
 * one -- and a number without one is "Unknown error", as the runtime answers.
 */

import { twins } from './cdecl.js';
import { EINVAL } from './globals.js';
import { wholeAddress } from '../common/pointers.js';
import { ownedByAll } from './thread-own.js';

/** @typedef {import('../common/text.js').Text} Text */

/**
 * @typedef {Object} ErrorHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {import('./thread-own.js').ThreadOwned} [ofThread]  each thread's own
 * @property {(bytes: number) => number} allocate
 * @property {() => number} errno  The calling thread's errno.
 * @property {(code: number) => void} setErrno
 * @property {() => number} doserrno
 * @property {(code: number) => void} setDoserrno
 */

/** The runtime's messages, by errno: `_sys_errlist`. */
const MESSAGES = [
    'No error', 'Operation not permitted', 'No such file or directory', 'No such process',
    'Interrupted function call', 'Input/output error', 'No such device or address',
    'Arg list too long', 'Exec format error', 'Bad file descriptor', 'No child processes',
    'Resource temporarily unavailable', 'Not enough space', 'Permission denied', 'Bad address',
    'Unknown error', 'Resource device', 'File exists', 'Improper link', 'No such device',
    'Not a directory', 'Is a directory', 'Invalid argument', 'Too many open files in system',
    'Too many open files', 'Inappropriate I/O control operation', 'Unknown error',
    'File too large', 'No space left on device', 'Invalid seek', 'Read-only file system',
    'Too many links', 'Broken pipe', 'Domain error', 'Result too large', 'Unknown error',
    'Resource deadlock avoided', 'Unknown error', 'Filename too long', 'No locks available',
    'Function not implemented', 'Directory not empty', 'Illegal byte sequence',
];

/** How many messages there are: `_sys_nerr`. */
export const SYSTEM_ERRORS = MESSAGES.length;

/** What an errno says. @param {number} code */
export const messageOf = code=>MESSAGES[code] ?? 'Unknown error';

/** The buffer strerror returns, and the most of a program's own words `_strerror` puts in it. */
const MESSAGE_ROOM = 256;
const LONGEST_WORDS = 94;

/**
 * @param {ErrorHost} host
 */
export function createErrorFunctions(host){
    const { guest } = host;

    /**
     * The buffers of the calling thread's answers, one a width, written over by the next call
     * as its documentation says.
     *
     * @type {() => Map<Text, number>}
     */
    const ownBuffers = (host.ofThread ?? ownedByAll)(()=>new Map());
    /** @param {Text} characters @param {string} text */
    const answered = (characters, text)=>{
        const buffers = ownBuffers();
        const buffer = buffers.get(characters) || host.allocate(MESSAGE_ROOM * characters.unit);
        if (buffer !== 0)
        {
            buffers.set(characters, buffer);
            characters.write(buffer, text, MESSAGE_ROOM);
        }
        return buffer;
    };
    /**
     * The secure forms: the message cut to what the buffer holds, which is no error; no buffer
     * or a size of zero is EINVAL, nothing written.
     *
     * @param {Text} characters @param {number} buffer @param {number} room @param {string} text
     */
    const stored = (characters, buffer, room, text)=>{
        if (wholeAddress(buffer) === 0 || room >>> 0 === 0)
        {
            host.setErrno(EINVAL);
            return EINVAL;
        }
        characters.write(wholeAddress(buffer), text, room >>> 0);
        return 0;
    };
    /** `_strerror`'s: the program's words if it gave any, and what its errno says. */
    const reported = (/** @type {Text} */ characters, /** @type {number} */ words)=>{
        const given = characters.optional(wholeAddress(words), LONGEST_WORDS);
        return `${given ? `${given}: ` : ''}${messageOf(host.errno())}\n`;
    };

    /**
     * _get_errno and _get_doserrno: no pointer is EINVAL, errno left as it was for
     * the caller to read.
     *
     * @param {string} sig @param {() => number} read
     */
    const getter = (sig, read)=>({
        sig,
        convention: /** @type {'cdecl'} */ ('cdecl'),
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [pointer])=>{
            if (wholeAddress(pointer) === 0)
            {
                return EINVAL;
            }
            guest.set32(pointer, read());
            return 0;
        },
    });

    /**
     * _set_errno and _set_doserrno.
     *
     * @param {string} sig @param {(code: number) => void} write
     */
    const setter = (sig, write)=>({
        sig,
        convention: /** @type {'cdecl'} */ ('cdecl'),
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [value])=>{
            write(value | 0);
            return 0;
        },
    });

    return {
        _get_errno: getter('errno_t _get_errno(int *value)', host.errno),
        _set_errno: setter('errno_t _set_errno(int value)', host.setErrno),
        _get_doserrno: getter('errno_t _get_doserrno(unsigned long *pValue)', host.doserrno),
        _set_doserrno: setter('errno_t _set_doserrno(unsigned long error_value)', host.setDoserrno),

        ...twins({ ansi: guest.A, utf16: guest.W }, {
            'strerror _wcserror': { sig: 'TCHAR *NAME(int errnum)',
                handler: (form, [code])=>answered(form, messageOf(code | 0)) },
            'strerror_s _wcserror_s': {
                sig: 'errno_t NAME(TCHAR *buffer, size_t size, int errnum)',
                handler: (form, [buffer, size, code])=>
                    stored(form, buffer, size, messageOf(code | 0)) },
            '_strerror __wcserror': { sig: 'TCHAR *NAME(const TCHAR *message)',
                handler: (form, [words])=>answered(form, reported(form, words)) },
            '_strerror_s __wcserror_s': {
                sig: 'errno_t NAME(TCHAR *buffer, size_t size, const TCHAR *message)',
                handler: (form, [buffer, size, words])=>
                    stored(form, buffer, size, reported(form, words)) },
        }),
    };
}
