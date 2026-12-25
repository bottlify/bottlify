/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MSVCP120.DLL, the Visual C++ 2013 C++ library, as far as a program without
 * iostreams asks it: its headers hold the containers and strings themselves, and
 * call the library to throw for them, to name an error code, to make a locale's
 * id and for threads (`cxx-threads.js`). Streams and locales are not here: an
 * import of one is missing, and said.
 */

import { borrowingFrom } from './borrowing.js';
import { cdecl } from './cdecl.js';
import { CPP_ERRORS, createCxxErrors, WINDOWS_ERRORS } from './cxx-errors.js';
import { createCxxFileFunctions } from './cxx-files.js';
import { struct } from '../../../system/layout.js';
import { createCxxMathFunctions } from './cxx-math.js';
import { createCxxThreadFunctions } from './cxx-threads.js';

/** What `_Throw_C_error`, by `_Thrd_result`; one that is none of these throws nothing. */
const C_ERRORS = new Map([[1, 11], [2, 11], [3, 16], [4, 22]]);
/** A _Cvtvec: its lead bytes a bit a byte. */
const CVTVEC = struct([['page', 'u32'], ['longest', 'u32'], ['isC', 'u32'], ['leads', 'u8', 32]])
    .at(4);

/**
 * @param {Record<string, any>} crt  MSVCR120's table: malloc, operator new and
 *        delete, `std::exception` and `_CxxThrowException`.
 * @param {import('./cxx-threads.js').CxxThreadHost
 *     & { addressOf: (name: string) => number, fpu?: import('./float.js').FloatHost }} host
 *        `addressOf`: where an export of this library was placed; `fpu`: absent, nothing that
 *        takes or answers a float or a double is added.
 * @returns {Record<string, any>}  Under the names of the process's width.
 */
export function createMsvcp120Functions(crt, host){
    const { guest } = host;
    const { table, named, nameOf, raiseSystem } = createCxxErrors(crt, host);
    /** A locale's id takes its value: 2015's headers do it themselves. */
    table[named('??0id@locale@std@@QAE@I@Z')] = { convention: 'thiscall', noRoom: 0,
        handler: (/** @type {number[]} */ [self, value])=>{
            guest.setPtr(self, value);
            return self;
        } };
    const windows = new Map(WINDOWS_ERRORS.flatMap(([errno, codes])=>
        codes.map(code=>/** @type {[number, number]} */ ([code, errno]))));
    table[named('?_Winerror_map@std@@YAPBDH@Z')] = cdecl(
        'const char *_Winerror_map(int errorCode)', ([code])=>nameOf(windows.get(code)));
    const throwCppError = (/** @type {number[]} */ [code])=>
        raiseSystem(CPP_ERRORS[code] ?? CPP_ERRORS[1]);
    table['?_Throw_Cpp_error@std@@YAXH@Z'] = cdecl('void _Throw_Cpp_error(int code)',
        throwCppError);
    table['?_Throw_C_error@std@@YAXH@Z'] = cdecl('void _Throw_C_error(int code)',
        ([code])=>{
            const errno = C_ERRORS.get(code);
            return errno === undefined ? 0 : raiseSystem(errno);
        });
    /** The locale's code page, its longest character, that it is "C", and its lead bytes. */
    table._Getcvt = { ...cdecl('void *_Getcvt(void *out)', ([out])=>{
        guest.fill(out, 0, CVTVEC.SIZE);
        guest.set32(out + CVTVEC.page, crt.___lc_codepage_func.handler([]));
        guest.set32(out + CVTVEC.longest, crt.___mb_cur_max_func.handler([]));
        guest.set32(out + CVTVEC.isC, 1);
        return out;
    }), noRoom: 0 };
    /** std::random_device's number: the system's, as rand_s gives it. */
    table['?_Random_device@std@@YAIXZ'] = { ...cdecl('unsigned int _Random_device(void)',
        ()=>borrowingFrom(crt)(4, at=>{
            crt.rand_s.handler([at]);
            return guest.u32(at);
        }, 0)), noRoom: 0 };
    return Object.assign(table, createCxxFileFunctions(crt, host, named),
        host.fpu ? createCxxMathFunctions(crt, { guest, fpu: host.fpu }) : {},
        createCxxThreadFunctions(crt, host, { vtable: '??_7_Pad@std@@6B@',
            addressOf: host.addressOf, named, cannotStart: ()=>raiseSystem(11) }));
}
