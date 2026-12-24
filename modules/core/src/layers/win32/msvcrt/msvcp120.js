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

import { wholeAddress } from '../common/pointers.js';
import { cdecl } from './cdecl.js';
import { createCxxFileFunctions } from './cxx-files.js';
import { createCxxMathFunctions } from './cxx-math.js';
import { createCxxThreadFunctions } from './cxx-threads.js';
import { longName } from './classes.js';
import { throwData, throwInfoOf, typeData } from './throw-data.js';

/** The classes it throws, each with its bases nearest first; every one an `exception`. */
const ERRORS = {
    bad_alloc: [],
    bad_function_call: [],
    logic_error: [],
    invalid_argument: ['logic_error'],
    length_error: ['logic_error'],
    out_of_range: ['logic_error'],
    runtime_error: [],
    overflow_error: ['runtime_error'],
    system_error: ['runtime_error'],
};

/** What `_Throw_Cpp_error` is told, as an errno: `std::thread`'s and `std::mutex`' failures. */
const CPP_ERRORS = [16, 22, 3, 12, 1, 36, 11];
/** And `_Throw_C_error`, by `_Thrd_result`; one that is none of these throws nothing. */
const C_ERRORS = new Map([[1, 11], [2, 11], [3, 16], [4, 22]]);
/** A _Cvtvec: three words and a bit a byte. */
const CVTVEC_SIZE = 44;
/** The generic category's object among the library's data. */
const CATEGORY = '_Generic_error_category@std';

/**
 * What `std::errc` calls each errno, the underscores of its names spaces.
 *
 * @type {[number, string][]}
 */
const GENERIC_ERRORS = [
    [1, 'operation not permitted'], [2, 'no such file or directory'], [3, 'no such process'],
    [4, 'interrupted'], [5, 'io error'], [6, 'no such device or address'],
    [7, 'argument list too long'], [8, 'executable format error'], [9, 'bad file descriptor'],
    [10, 'no child process'], [11, 'resource unavailable try again'], [12, 'not enough memory'],
    [13, 'permission denied'], [14, 'bad address'], [16, 'device or resource busy'],
    [17, 'file exists'], [18, 'cross device link'], [19, 'no such device'],
    [20, 'not a directory'], [21, 'is a directory'], [22, 'invalid argument'],
    [23, 'too many files open in system'], [24, 'too many files open'],
    [25, 'inappropriate io control operation'], [27, 'file too large'],
    [28, 'no space on device'], [29, 'invalid seek'], [30, 'read only file system'],
    [31, 'too many links'], [32, 'broken pipe'], [33, 'argument out of domain'],
    [34, 'result out of range'], [36, 'resource deadlock would occur'],
    [38, 'filename too long'], [39, 'no lock available'], [40, 'function not supported'],
    [41, 'directory not empty'], [42, 'illegal byte sequence'], [100, 'address in use'],
    [101, 'address not available'], [102, 'address family not supported'],
    [103, 'connection already in progress'], [104, 'bad message'], [105, 'operation canceled'],
    [106, 'connection aborted'], [107, 'connection refused'], [108, 'connection reset'],
    [109, 'destination address required'], [110, 'host unreachable'],
    [111, 'identifier removed'], [112, 'operation in progress'], [113, 'already connected'],
    [114, 'too many symbolic link levels'], [115, 'message size'], [116, 'network down'],
    [117, 'network reset'], [118, 'network unreachable'], [119, 'no buffer space'],
    [120, 'no message available'], [121, 'no link'], [122, 'no message'],
    [123, 'no protocol option'], [124, 'no stream resources'], [125, 'not a stream'],
    [126, 'not connected'], [127, 'state not recoverable'], [128, 'not a socket'],
    [129, 'not supported'], [130, 'operation not supported'], [132, 'value too large'],
    [133, 'owner dead'], [134, 'protocol error'], [135, 'protocol not supported'],
    [136, 'wrong protocol type'], [137, 'stream timeout'], [138, 'timed out'],
    [139, 'text file busy'], [140, 'operation would block'],
];

/** The errno a Windows error is in `std::errc`'s terms. @type {[number, number[]][]} */
const WINDOWS_ERRORS = [
    [2, [2, 3]], [4, [10004]], [5, [1011, 1012, 1013, 110, 25, 30, 29]], [11, [21, 1237]],
    [12, [8, 14]], [13, [5, 16, 12, 998, 32, 19, 82, 10013]], [14, [10014]],
    [16, [170, 142, 2404, 2401]], [17, [80, 183]], [18, [17]], [19, [15, 20, 55]],
    [22, [6, 123, 131, 267, 10022]], [24, [4, 10024]], [28, [39, 112]], [38, [111, 10063]],
    [39, [33, 212]], [40, [1]], [41, [145]], [100, [10048]], [101, [10049]], [102, [10047]],
    [103, [10037]], [105, [995]], [106, [10053]], [107, [10061]], [108, [10054]], [109, [10039]],
    [110, [10065]], [112, [10036]], [113, [10056]], [115, [10040]], [116, [10050]],
    [117, [10052]], [118, [10051]], [119, [10055]], [123, [10042]], [126, [10057]],
    [128, [10038]], [130, [10045]], [135, [10043]], [136, [10041]], [138, [10060]],
    [140, [10035]],
];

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
    const pointer = guest.pointerSize;
    /** A name of this library, as the process's compiler decorates it. @param {string} name */
    const named = name=>(pointer === 8 ? longName(name)
        .replace(/^(\?\?0id@.*)@I@Z$/, '$1@_K@Z') : name);
    /** @param {(args: number[]) => unknown} handler */
    const thiscall = handler=>({ convention: 'thiscall', handler, noRoom: 0 });
    /** std::exception's own: a message and whether it is the object's, after the vtable. */
    const size = pointer === 8 ? 24 : 12;
    const base = {
        copy: crt['??0exception@std@@QAE@ABV01@@Z'],
        make: crt['??0exception@std@@QAE@ABQBD@Z'],
        destroy: crt['??1exception@std@@UAE@XZ'],
    };
    const WHAT = named('?what@exception@std@@UBEPBDXZ');
    const COPY = named('??0exception@std@@QAE@ABV01@@Z');

    /** A text kept for good, one copy of each. @type {Map<string, number>} */
    const texts = new Map();
    /** @param {string} text */
    const textAt = text=>{
        let at = texts.get(text) ?? 0;
        if (at === 0)
        {
            at = wholeAddress(crt.malloc.handler([text.length + 1]));
            if (at !== 0)
            {
                guest.writeAnsi(at, text);
                texts.set(text, at);
            }
        }
        return at;
    };

    /** @param {string} name */
    const vtableOf = name=>`??_7${name}@std@@6B@`;
    /** @param {string} name */
    const copierOf = name=>named(`??0${name}@std@@QAE@ABV01@@Z`);
    /** @param {string} name */
    const destructorOf = name=>named(`??1${name}@std@@UAE@XZ`);

    /**
     * An exception of one of the classes thrown into the program, its message a
     * copy: the object on the runtime's heap, where the compiler would have put it
     * in the throwing frame, and the catch that ends it destroys it.
     *
     * @param {string} name @param {number} message
     * @param {(object: number) => void} [rest]  Writes what the class has past an exception's.
     */
    const raise = (name, message, rest = ()=>{})=>{
        const object = wholeAddress(crt.malloc.handler([size + 2 * pointer]));
        if (object === 0)
        {
            return crt.abort.handler([]);
        }
        guest.setPtr(object + size, wholeAddress(message));
        base.make.handler([object, object + size]);
        guest.setPtr(object, host.addressOf(vtableOf(name)));
        rest(object);
        return crt._CxxThrowException.handler([object,
            host.addressOf(throwInfoOf(`${name}@std`))]);
    };

    /** A system_error: the exception, then its error code - an errno and its category. */
    const raiseSystem = (/** @type {number} */ errno)=>{
        const text = generic.get(errno);
        // The message it was given and the code's own, which are one here.
        return raise('system_error', textAt(`${text}: ${text}`), object=>{
            guest.set32(object + size, errno);
            guest.setPtr(object + size + pointer, host.addressOf(CATEGORY));
        });
    };

    /** @type {Record<string, any>} */
    const table = {
        [WHAT]: crt['?what@exception@std@@UBEPBDXZ'],
        [COPY]: base.copy,
        ...typeData(pointer, 'exception@std', { size, copier: COPY }),
        [named('??0id@locale@std@@QAE@I@Z')]: thiscall(([self, value])=>{
            guest.setPtr(self, value);
            return self;
        }),
        '?_Xbad_alloc@std@@YAXXZ': cdecl('void _Xbad_alloc(void)',
            ()=>raise('bad_alloc', textAt('bad allocation'))),
        '?_Xbad_function_call@std@@YAXXZ': cdecl('void _Xbad_function_call(void)',
            ()=>raise('bad_function_call', textAt('bad function call'))),
    };
    for (const [name, bases] of Object.entries(ERRORS))
    {
        if (!name.startsWith('bad_') && name !== 'logic_error' && name !== 'system_error')
        {
            table[named(`?_X${name}@std@@YAXPBD@Z`)] = cdecl(
                `void _X${name}(const char *message)`, ([message])=>raise(name, message));
        }
        Object.assign(table, {
            [copierOf(name)]: thiscall(([self, other])=>{
                base.copy.handler([self, other]);
                guest.setPtr(self, host.addressOf(vtableOf(name)));
                if (name === 'system_error')
                {
                    guest.copy(self + size, wholeAddress(other) + size, 2 * pointer);
                }
                return self;
            }),
            [destructorOf(name)]: thiscall(([self])=>base.destroy.handler([self])),
            // The deleting destructor the vtable holds: one object, freed if asked.
            [named(`??_G${name}@std@@UAEPAXI@Z`)]: thiscall(([self, flags])=>{
                base.destroy.handler([self]);
                if ((flags & 1) !== 0)
                {
                    crt['??3@YAXPAX@Z'].handler([self]);
                }
                return self;
            }),
            // The vtable, exported at its first slot: no object locator before
            // it, so typeid of one finds no type.
            [vtableOf(name)]: { data: ()=>new Uint8Array(3 * pointer), entry: pointer, pointers: [
                { at: pointer, to: named(`??_G${name}@std@@UAEPAXI@Z`) },
                { at: 2 * pointer, to: WHAT }] },
            ...typeData(pointer, `${name}@std`, {
                size: name === 'system_error' ? size + 2 * pointer : size,
                copier: copierOf(name) }),
            ...throwData(pointer, [name, ...bases, 'exception'].map(one=>`${one}@std`),
                destructorOf(name)),
        });
    }

    const generic = new Map(GENERIC_ERRORS);
    const windows = new Map(WINDOWS_ERRORS.flatMap(([errno, codes])=>
        codes.map(code=>/** @type {[number, number]} */ ([code, errno]))));
    /** The error's name, or null for one `std::errc` has none for. @param {number} [errno] */
    const nameOf = errno=>{
        const text = errno === undefined ? undefined : generic.get(errno);
        return text === undefined ? 0 : textAt(text);
    };
    table[named('?_Syserror_map@std@@YAPBDH@Z')] = cdecl(
        'const char *_Syserror_map(int errorCode)', ([code])=>nameOf(code | 0));
    table[named('?_Winerror_map@std@@YAPBDH@Z')] = cdecl(
        'const char *_Winerror_map(int errorCode)', ([code])=>nameOf(windows.get(code | 0)));
    /** A std::string made at `out`: sixteen characters of its own, or a block; length, capacity. */
    const makeString = (/** @type {number} */ out, /** @type {string} */ text)=>{
        const capacity = text.length | 15;
        const at = capacity === 15 ? out
            : wholeAddress(crt['??2@YAPAXI@Z'].handler([capacity + 1]));
        if (at !== out)
        {
            guest.setPtr(out, at);
        }
        guest.writeAnsi(at, text);
        guest.setPtr(out + 16, text.length);
        guest.setPtr(out + 16 + pointer, capacity);
        return out;
    };
    /** An error code or condition: a number, then the category it is of. @param {number} at */
    const errorAt = at=>({ value: guest.i32(at), category: guest.ptr(at + pointer) });
    /** Whether an error is a category's own `value`. */
    const equivalent = (/** @type {number} */ self, /** @type {number} */ value,
        /** @type {number} */ error)=>
    {
        const its = errorAt(wholeAddress(error));
        return Number(its.category === wholeAddress(self) && its.value === (value | 0));
    };
    /**
     * The generic category, which an error code thrown here names: a program asks
     * it its name, what an errno means, and whether two errors are one, through the
     * vtable, where a compiler puts the later of two overloads first.
     *
     * @type {[string, string, (args: number[]) => number][]}  Each name, its declaration
     *     without `this`, and what it does, `this` first.
     */
    const category = [
        ['destroy', 'void *Destroy(UINT flags)', ([self])=>self],
        ['name', 'const char *Name(void)', ()=>textAt('generic')],
        ['message', 'void *Message(void *out, int value)', ([, out, code])=>
            makeString(wholeAddress(out), generic.get(code | 0) ?? 'unknown error')],
        ['condition', 'void *Condition(void *made, int value)', ([self, out, code])=>{
            guest.set32(wholeAddress(out), code);
            guest.setPtr(wholeAddress(out) + pointer, self);
            return wholeAddress(out);
        }],
        ['equivalentCode', 'BOOL EquivalentCode(void *code, int value)',
            ([self, error, value])=>equivalent(self, value, error)],
        ['equivalentCondition',
            'BOOL EquivalentCondition(int value, void *condition)',
            ([self, value, condition])=>equivalent(self, value, condition)],
    ];
    for (const [name, sig, handler] of category)
    {
        table[`${CATEGORY}::${name}`] = { ...thiscall(handler), sig };
    }
    table[`${CATEGORY}::vtable`] = { data: ()=>new Uint8Array(category.length * pointer),
        pointers: category.map(([name], index)=>({ at: index * pointer,
            to: `${CATEGORY}::${name}` })) };
    table[CATEGORY] = { data: ()=>new Uint8Array(pointer),
        pointers: [{ at: 0, to: `${CATEGORY}::vtable` }] };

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
        const at = wholeAddress(out);
        guest.fill(at, 0, CVTVEC_SIZE);
        guest.set32(at, crt.___lc_codepage_func.handler([]));
        guest.set32(at + 4, crt.___mb_cur_max_func.handler([]));
        guest.set32(at + 8, 1);
        return at;
    }), noRoom: 0 };
    /** std::random_device's number: the system's, as rand_s gives it. */
    table['?_Random_device@std@@YAIXZ'] = { ...cdecl('unsigned int _Random_device(void)', ()=>{
        const at = wholeAddress(crt.calloc.handler([1, 4]));
        crt.rand_s.handler([at]);
        const number = guest.u32(at);
        crt.free.handler([at]);
        return number;
    }), noRoom: 0 };
    return Object.assign(table, createCxxFileFunctions(crt, host, named),
        host.fpu ? createCxxMathFunctions(crt, { guest, fpu: host.fpu }) : {},
        createCxxThreadFunctions(crt, host, { vtable: '??_7_Pad@std@@6B@',
            addressOf: host.addressOf, named, cannotStart: ()=>raiseSystem(11) }));
}
