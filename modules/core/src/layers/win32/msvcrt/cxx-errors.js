/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The exceptions a C++ library of Visual C++ throws for its headers, and its error codes: the
 * classes as a catch in the program sees them, the names of `std::errc`'s numbers, and the
 * categories a code is of. Shared by 2013's library and 2015's (`msvcp120.js`, `msvcp140.js`).
 */

import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import { cdecl } from './cdecl.js';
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
    regex_error: ['runtime_error'],
};

/** What `_Throw_Cpp_error` is told, as an errno: `std::thread`'s and `std::mutex`' failures. */
export const CPP_ERRORS = [16, 22, 3, 12, 1, 36, 11];
/** The generic category's object among the library's data, and the number it is known by. */
export const GENERIC = '_Generic_error_category@std';
const GENERIC_NUMBER = 3;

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
export const WINDOWS_ERRORS = [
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

/** A std::string: its characters or where they are, how many, and how many it has room for. */
const STRING = struct([['text', 'u8', 16], ['length', 'ptr'], ['room', 'ptr']]);

/**
 * @param {Record<string, any>} crt  MSVCR120's table: malloc, operator new and
 *        delete, `std::exception` and `_CxxThrowException`.
 * @param {{ guest: import('../common/guest.js').Guest, addressOf: (name: string) => number }} host
 *        `addressOf`: where an export of this library was placed.
 * @param {{ numbered?: boolean }} [edition]  `numbered`: a category is known by the number it
 *        holds, since Visual C++ 2015, as a program has objects of its own for one.
 */
export function createCxxErrors(crt, host, { numbered = false } = {}){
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
        guest.setPtr(object + size, message);
        base.make.handler([object, object + size]);
        guest.setPtr(object, host.addressOf(vtableOf(name)));
        rest(object);
        return crt._CxxThrowException.handler([object,
            host.addressOf(throwInfoOf(`${name}@std`))]);
    };

    /** A system_error: the exception, then its error code - a number and its category. */
    const raiseCode = (/** @type {string} */ category, /** @type {number} */ code,
        /** @type {string} */ text)=>raise('system_error', textAt(text), object=>{
        guest.set32(object + size, code);
        guest.setPtr(object + size + pointer, host.addressOf(category));
    });
    /** One of an errno: the message it was given and the code's own, which are one here. */
    const raiseSystem = (/** @type {number} */ errno)=>raiseCode(GENERIC, errno,
        `${generic.get(errno)}: ${generic.get(errno)}`);
    /** A regex_error: the exception, then which it is. */
    const raiseRegex = (/** @type {number} */ code, /** @type {string} */ text)=>
        raise('regex_error', textAt(text), object=>guest.set32(object + size, code));

    /** What a class has past an exception's, in pointers. @type {Record<string, number>} */
    const more = { system_error: 2, regex_error: 1 };

    /** @type {Record<string, any>} */
    const table = {
        [WHAT]: crt['?what@exception@std@@UBEPBDXZ'],
        [COPY]: base.copy,
        ...typeData(pointer, 'exception@std', { size, copier: COPY }),
        '?_Xbad_alloc@std@@YAXXZ': cdecl('void _Xbad_alloc(void)',
            ()=>raise('bad_alloc', textAt('bad allocation'))),
        '?_Xbad_function_call@std@@YAXXZ': cdecl('void _Xbad_function_call(void)',
            ()=>raise('bad_function_call', textAt('bad function call'))),
    };
    for (const [name, bases] of Object.entries(ERRORS))
    {
        // 2013's headers throw their own.
        if (name === 'regex_error' && !numbered)
        {
            continue;
        }
        if (!/^(bad_.*|logic_error|system_error|regex_error)$/.test(name))
        {
            table[named(`?_X${name}@std@@YAXPBD@Z`)] = cdecl(
                `void _X${name}(const char *message)`, ([message])=>raise(name, message));
        }
        Object.assign(table, {
            [copierOf(name)]: thiscall(([self, other])=>{
                base.copy.handler([self, other]);
                guest.setPtr(self, host.addressOf(vtableOf(name)));
                if (more[name])
                {
                    guest.copy(self + size, other + size, more[name] * pointer);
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
                size: size + (more[name] ?? 0) * pointer,
                copier: copierOf(name) }),
            ...throwData(pointer, [name, ...bases, 'exception'].map(one=>`${one}@std`),
                destructorOf(name)),
        });
    }

    const generic = new Map(GENERIC_ERRORS);
    /** The error's name, or null for one `std::errc` has none for. @param {number} [errno] */
    const nameOf = errno=>{
        const text = errno === undefined ? undefined : generic.get(errno);
        return text === undefined ? 0 : textAt(text);
    };
    table[named('?_Syserror_map@std@@YAPBDH@Z')] = cdecl(
        'const char *_Syserror_map(int errorCode)', ([code])=>nameOf(code));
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
        const { length, room } = STRING.at(pointer);
        guest.setPtr(out + length, text.length);
        guest.setPtr(out + room, capacity);
        return out;
    };
    /** An error code or condition: a number, then the category it is of. @param {number} at */
    const errorAt = at=>({ value: guest.i32(at), category: guest.ptr(at + pointer) });
    /** One category or another: by the object, or by the number it holds. */
    const known = (/** @type {number} */ category)=>(numbered ? guest.ptr(category + pointer)
        : category);
    /** Whether an error is `value` of a category. */
    const equivalent = (/** @type {number} */ category, /** @type {number} */ value,
        /** @type {number} */ error)=>
    {
        const its = errorAt(error);
        return Number(known(its.category) === known(category)
            && its.value === value);
    };
    /**
     * A category an error code thrown here names: a program asks it its name, what a
     * number means, and whether two errors are one, through the vtable, where a compiler
     * puts the later of two overloads first.
     *
     * @param {string} as  Its object among the library's data. @param {string} called
     * @param {number} number  @param {(code: number) => string} textOf
     * @param {(code: number) => { value: number, category: string }} [conditionOf]  What a
     *     number is as a condition: itself, of this category, or another's.
     */
    const addCategory = (as, called, number, textOf,
        conditionOf = value=>({ value, category: as }))=>
    {
        /** @type {[string, string, (args: number[]) => number][]}  Name, declaration, `this` first. */
        const methods = [
            ['destroy', 'void *Destroy(UINT flags)', ([self])=>self],
            ['name', 'const char *Name(void)', ()=>textAt(called)],
            ['message', 'void *Message(void *out, int value)', ([, out, code])=>
                makeString(out, textOf(code))],
            ['condition', 'void *Condition(void *made, int value)', ([, out, code])=>{
                const { value, category } = conditionOf(code);
                guest.set32(out, value);
                guest.setPtr(out + pointer, host.addressOf(category));
                return out;
            }],
            ['equivalentCode', 'BOOL EquivalentCode(void *code, int value)',
                ([self, error, value])=>equivalent(self, value, error)],
            ['equivalentCondition',
                'BOOL EquivalentCondition(int value, void *condition)',
                ([, code, condition])=>{
                    const { value, category } = conditionOf(code);
                    return equivalent(host.addressOf(category), value, condition);
                }],
        ];
        for (const [name, sig, handler] of methods)
        {
            table[`${as}::${name}`] = { ...thiscall(handler), sig };
        }
        table[`${as}::vtable`] = { data: ()=>new Uint8Array(methods.length * pointer),
            pointers: methods.map(([name], index)=>({ at: index * pointer,
                to: `${as}::${name}` })) };
        table[as] = { data: ()=>{
            const bytes = new Uint8Array(2 * pointer);
            bytes[pointer] = number;
            return bytes;
        }, pointers: [{ at: 0, to: `${as}::vtable` }] };
    };
    addCategory(GENERIC, 'generic', GENERIC_NUMBER, code=>generic.get(code) ?? 'unknown error');
    return { table, named, textAt, nameOf, raise, raiseSystem, raiseCode, raiseRegex, addCategory };
}
