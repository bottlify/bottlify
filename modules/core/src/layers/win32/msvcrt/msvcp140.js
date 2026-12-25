/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MSVCP140.DLL, the C++ library of Visual C++ 2015 to 2022, as far as a program without
 * iostreams asks it: what its headers throw through the library and how they name an error
 * code, threads with a mutex and a condition variable in the program's own objects, the
 * opening of a stream's file, and `std::random_device`. Streams, locales, `exception_ptr`,
 * futures and the Concurrency classes are not here: an import of one is missing, and said.
 */

import { borrowingFrom } from './borrowing.js';
import { cdecl } from './cdecl.js';
import { createCxxErrors, CPP_ERRORS, GENERIC, WINDOWS_ERRORS } from './cxx-errors.js';
import { createCxxFileFunctions } from './cxx-files.js';
import { createCxxThreadFunctions } from './cxx-threads.js';

/** What `_Throw_C_error` throws, by `_Thrd_result`; one that is none of these ends the process. */
const C_ERRORS = new Map([[1, 11], [2, 11], [3, 16], [4, 22]]);
/** The Windows errors 2015's library maps otherwise than 2013's, or 2013's did not. */
const LATER_ERRORS = [[50, 129], [53, 2], [67, 2], [87, 22], [109, 32], [121, 138], [123, 2],
    [206, 38], [258, 138], [1460, 138], [4393, 22], [10009, 9]];
/** `std::regex_constants::error_type`'s names, by number. */
const REGEX_ERRORS = ['collate', 'ctype', 'escape', 'backref', 'brack', 'paren', 'brace',
    'badbrace', 'range', 'space', 'badrepeat', 'complexity', 'stack', 'parse', 'syntax'];
const SYSTEM = '_System_error_category@std';
/** The number `system_category` is known by. */
const SYSTEM_NUMBER = 7;
/** FormatMessage's flags: the system's text, no inserts. */
const FROM_SYSTEM = 0x1200;
const MESSAGE_ROOM = 512;

/**
 * @param {Record<string, any>} crt  A C runtime's table: malloc, `std::exception` and
 *        `_CxxThrowException`, _beginthreadex and the files'.
 * @param {import('./cxx-threads.js').CxxThreadHost & { addressOf: (name: string) => number }} host
 *        `addressOf`: where an export of this library was placed.
 * @returns {Record<string, any>}  Under the names of the process's width.
 */
export function createMsvcp140Functions(crt, host){
    const { guest, kernel32 } = host;
    const { table, named, raiseSystem, raiseCode, raiseRegex, addCategory } =
        createCxxErrors(crt, host, { numbered: true });
    const borrowing = borrowingFrom(crt);
    const windows = new Map([...WINDOWS_ERRORS.flatMap(([errno, codes])=>
        codes.map(code=>/** @type {[number, number]} */ ([code, errno]))),
    .../** @type {[number, number][]} */ (LATER_ERRORS)]);
    const errnoOf = (/** @type {number} */ code)=>windows.get(code) ?? 0;

    /** Windows' own text for an error, its line's end and full stop's blanks left out. */
    const systemText = (/** @type {number} */ code)=>borrowing(MESSAGE_ROOM, at=>{
        const length = kernel32().FormatMessageA.handler([FROM_SYSTEM, 0, code, 0, at,
            MESSAGE_ROOM, 0]);
        return length ? guest.A.read(at, length).trimEnd() : 'unknown error';
    }, 'unknown error');
    addCategory(SYSTEM, 'system', SYSTEM_NUMBER, systemText, code=>{
        const errno = errnoOf(code);
        return errno === 0 && code !== 0 ? { value: code, category: SYSTEM }
            : { value: errno, category: GENERIC };
    });

    /** 0 for one `std::errc` has none for. */
    table['?_Winerror_map@std@@YAHH@Z'] = { ...cdecl('int _Winerror_map(int code)',
        ([code])=>errnoOf(code | 0)), noRoom: 0 };
    table['?_Throw_Cpp_error@std@@YAXH@Z'] = cdecl('void _Throw_Cpp_error(int code)',
        ([code])=>raiseSystem(CPP_ERRORS[code] ?? CPP_ERRORS[1]));
    table['?_Throw_C_error@std@@YAXH@Z'] = cdecl('void _Throw_C_error(int code)', ([code])=>{
        const errno = C_ERRORS.get(code);
        return errno === undefined ? crt.abort.handler([]) : raiseSystem(errno);
    });
    table['?_XGetLastError@std@@YAXXZ'] = cdecl('void _XGetLastError(void)', ()=>{
        const code = kernel32().GetLastError.handler([]) | 0;
        return raiseCode(SYSTEM, code, systemText(code));
    });
    table['?_Xregex_error@std@@YAXW4error_type@regex_constants@1@@Z'] = cdecl(
        'void _Xregex_error(int type)', ([type])=>raiseRegex(type, REGEX_ERRORS[type]
            ? `regex_error(error_${REGEX_ERRORS[type]})` : 'regex_error'));
    table['?_Random_device@std@@YAIXZ'] = { ...cdecl('unsigned int _Random_device(void)',
        ()=>borrowing(4, at=>{
            crt.rand_s.handler([at]);
            return guest.u32(at);
        }, 0)), noRoom: 0 };
    // Of 2013's files a stream's opening alone kept its name and its contract.
    const files = Object.entries(createCxxFileFunctions(crt, host, named))
        .filter(([name])=>name.startsWith('?_Fiopen@std@@'));
    return Object.assign(table, Object.fromEntries(files), createCxxThreadFunctions(crt, host, {
        vtable: '', addressOf: host.addressOf, named, inPlace: true,
        cannotStart: ()=>raiseSystem(11) }));
}
