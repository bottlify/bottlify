/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Resources: what a program packed into its own image and reads back at runtime.
 *
 * Four calls that look like a pipeline and are not. FindResource locates an
 * entry, SizeofResource says how long it is, LoadResource is documented as
 * loading it and LockResource as pinning it - but the bytes were mapped with
 * the image and were never anywhere else, so LoadResource is arithmetic and
 * LockResource the identity. Both still exist because a program calls all four
 * in order and checks each result.
 *
 * The reader itself lives in the loader, where the PE format is understood, and
 * arrives through the host. This layer may not reach into that one, and the
 * split is worth keeping for a reason beyond the boundary check: what a
 * resource *means* is this file's business, and where it sits in a file is not.
 */

/** Codes this surface reports. */
import { forwarded, pointerArg, wholeAddress } from '../common/pointers.js';
import { afterWait } from '../after-wait.js';

const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_RESOURCE_DATA_NOT_FOUND = 1812;
const ERROR_RESOURCE_TYPE_NOT_FOUND = 1813;
const ERROR_RESOURCE_NAME_NOT_FOUND = 1814;
const ERROR_RESOURCE_LANG_NOT_FOUND = 1815;
/** What memory calls an access to an address that is not there. */
const GUEST_ACCESS = 'GUEST_ACCESS';

/**
 * A pointer below this cannot be a string, so it is an integer identifier.
 * MAKEINTRESOURCE is exactly this trick, and the reason no resource name may
 * live in the first 64 KiB of the address space.
 */
const MAX_INTEGER_RESOURCE = 0x10000;

/** A resource name is at most this many characters; longer is a pointer that is not one. */
const MAX_NAME = 260;

/** @param {number[] & { high?: number[] }} args @param {number} index */
const address = (args, index)=>args.high ? pointerArg(args, index) : wholeAddress(args[index]);

/**
 * @typedef {Object} ResourceHost
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(instance: number, type: number | string, name: number | string,
 *            language?: number | null) => number} resourceHandle
 *           The loader's reader, bound to a module. An instance of zero means
 *           the running program, which is what a program passes for its own.
 *           No language means the first there is.
 * @property {(instance: number, each: (type: number | string, name: number | string,
 *     language: number | string) => boolean) => void} [visitResources]
 *           Visit the mapped directory synchronously until the visitor returns false.
 * @property {(instance: number, handle: number, size: boolean) => number | null} resourceValue
 *           The size or payload address read from a live resource entry.
 * @property {(entry: number, args: number[], thread?: unknown) => number | Promise<number>} [call]
 *           Runs an enumeration callback. Absent in a build with no bridge.
 * @property {() => unknown} [callerThread]
 *           The thread whose call is being answered, named on every callback
 *           after the first because the bridge has let the call go by then.
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 */

/**
 * @param {ResourceHost} host
 */
export function createResourceFunctions(host){
    const andThen = afterWait(host);
    const { guest } = host;
    /**
     * A resource type or name argument. Below 64 KiB it is an integer; above,
     * a pointer to a string. Reading the wrong one of the two turns a numeric
     * type into a wild pointer. A string that is `#` and decimal digits names
     * that integer, which is how a resource script's numeric id travels as
     * text.
     *
     * @param {number} value
     * @param {boolean} [wide]
     * @returns {number | string | null}  null for a wide name there is no reader for
     */
    const identifier = (value, wide = false)=>{
        const raw = wholeAddress(value);
        if (raw < MAX_INTEGER_RESOURCE)
        {
            return raw;
        }
        const text = guest.text(raw, wide, wide ? MAX_NAME * 2 : MAX_NAME);
        const numbered = /^#(\d+)$/.exec(text);
        if (numbered)
        {
            const number = Number(numbered[1]);
            return number < MAX_INTEGER_RESOURCE ? number : text;
        }
        return text;
    };

    /** @param {number} code */
    const fail = code=>{
        host.setLastError(code);
        return 0;
    };

    /** @param {number | string} key @param {number | string | null} asked */
    const sameKey = (key, asked)=>typeof key === 'string' && typeof asked === 'string'
        ? key.toLowerCase() === asked.toLowerCase()
        : key === asked;

    /**
     * Which level of the tree a failed lookup stopped at: Windows says whether
     * the type, the name within it or the language was missing, and a program
     * that falls back from one language to another reads which.
     *
     * @param {number} instance @param {number | string | null} type
     * @param {number | string | null} name
     */
    const missing = (instance, type, name)=>{
        let error = ERROR_RESOURCE_TYPE_NOT_FOUND;
        host.visitResources?.(instance, (kind, key)=>{
            if (sameKey(kind, type))
            {
                if (sameKey(key, name))
                {
                    error = ERROR_RESOURCE_LANG_NOT_FOUND;
                    return false;
                }
                error = ERROR_RESOURCE_NAME_NOT_FOUND;
            }
            return true;
        });
        return error;
    };

    /**
     * @param {number} instance @param {number} type @param {number} name
     * @param {number | null} language @param {boolean} [wide]
     */
    const find = (instance, type, name, language, wide = false)=>{
        let wantedType;
        let wantedName;
        // A name that is not there is a page fault the lookup catches and
        // answers: a program that passes what an enumeration it thought had
        // run left in its variable gets ERROR_INVALID_PARAMETER back.
        try
        {
            wantedType = identifier(type, wide);
            wantedName = identifier(name, wide);
        }
        catch (e){
            if (/** @type {{ code?: string }} */ (e)?.code !== GUEST_ACCESS)
            {
                throw e;
            }
            return fail(ERROR_INVALID_PARAMETER);
        }
        const module = wholeAddress(instance);
        const handle = wantedType === null || wantedName === null ? 0
            : host.resourceHandle(module, wantedType, wantedName, language);
        return handle || fail(missing(module, wantedType, wantedName));
    };

    /**
     * EnumResourceLanguages, either width.
     *
     * @param {number[]} args @param {boolean} wide
     * @returns {number | Promise<number>}
     */
    const enumLanguages = (args, wide)=>{
        const instance = address(args, 0);
        const type = address(args, 1);
        const name = address(args, 2);
        const callback = address(args, 3);
        if (!host.call || callback === 0)
        {
            return fail(ERROR_RESOURCE_TYPE_NOT_FOUND);
        }
        const wantedType = identifier(type, wide);
        const wantedName = identifier(name, wide);
        // Guest callbacks may unload the image. Keep only the language
        // IDs across those calls, never a borrowed window or the full tree.
        /** @type {number[]} */
        const languages = [];
        let error = ERROR_RESOURCE_TYPE_NOT_FOUND;
        host.visitResources?.(instance, (kind, key, language)=>{
            if (sameKey(kind, wantedType))
            {
                error = ERROR_RESOURCE_NAME_NOT_FOUND;
                if (sameKey(key, wantedName) && typeof language === 'number')
                {
                    languages.push(language);
                }
            }
            return true;
        });
        if (!languages.length)
        {
            return fail(error);
        }
        const thread = host.callerThread?.();
        const call = /** @type {NonNullable<typeof host.call>} */ (host.call);
        let at = 0;
        /** @param {number} went @returns {number | Promise<number>} */
        const resume = went=>((went | 0) === 0 ? 1 : next());
        /** @returns {number | Promise<number>} */
        const next = ()=>{
            while (at < languages.length)
            {
                const answer = call(callback,
                    /** @type {number[]} */ ([forwarded(args, 0), forwarded(args, 1),
                        forwarded(args, 2), languages[at++], forwarded(args, 4, true)]), thread);
                if (typeof answer !== 'number')
                {
                    return andThen(answer, resume);
                }
                if ((answer | 0) === 0)
                {
                    break;
                }
            }
            return 1;
        };
        return next();
    };

    /** @param {(number | string)[]} keys @param {number | string} value */
    const include = (keys, value)=>{
        for (const key of keys)
        {
            if (sameKey(key, value))
            {
                return;
            }
        }
        keys.push(value);
    };

    /**
     * Calls `callback` with each of `keys` in turn until it answers FALSE: a
     * string key lives in guest memory for the length of its callback and no
     * longer, as Windows' does, and a number goes as the integer resource it is.
     * FALSE when the callback stopped it early, as Windows answers.
     *
     * @param {(number | string)[]} keys @param {boolean} wide @param {number} callback
     * @param {(key: number) => number[]} argsOf  the callback's arguments for a key
     * @returns {number | Promise<number>}
     */
    const callEach = (keys, wide, callback, argsOf)=>{
        const thread = host.callerThread?.();
        const call = /** @type {NonNullable<typeof host.call>} */ (host.call);
        let at = 0;
        /** @param {number} went @returns {number | Promise<number>} */
        const resume = went=>((went | 0) === 0 ? 0 : next());
        /** @returns {number | Promise<number>} */
        const next = ()=>{
            while (at < keys.length)
            {
                const key = keys[at++];
                let pointer = 0;
                let answer;
                try
                {
                    if (typeof key === 'string')
                    {
                        if (!host.allocate)
                        {
                            continue;
                        }
                        pointer = host.allocate((key.length + 1) * (wide ? 2 : 1));
                        if (!pointer)
                        {
                            return fail(ERROR_NOT_ENOUGH_MEMORY);
                        }
                        guest.setText(pointer, key, wide);
                    }
                    answer = call(callback, argsOf(pointer || Number(key)), thread);
                }
                catch (e){
                    if (pointer)
                    {
                        host.free?.(pointer);
                    }
                    throw e;
                }
                if (typeof answer !== 'number')
                {
                    const done = pointer ? answer.finally(()=>host.free?.(pointer)) : answer;
                    return andThen(done, resume);
                }
                if (pointer)
                {
                    host.free?.(pointer);
                }
                if ((answer | 0) === 0)
                {
                    return 0;
                }
            }
            return 1;
        };
        return next();
    };

    /**
     * EnumResourceNames, either width: each name of the type once, whatever
     * languages it comes in, in the order the image lists them.
     *
     * @param {number[]} args @param {boolean} wide
     * @returns {number | Promise<number>}
     */
    const enumNames = (args, wide)=>{
        const instance = address(args, 0);
        const type = address(args, 1);
        const callback = address(args, 2);
        if (!host.call || callback === 0)
        {
            return fail(ERROR_RESOURCE_TYPE_NOT_FOUND);
        }
        const wantedType = identifier(type, wide);
        /** @type {(number | string)[]} */
        const names = [];
        host.visitResources?.(instance, (kind, name)=>{
            if (sameKey(kind, wantedType))
            {
                include(names, name);
            }
            return true;
        });
        if (names.length === 0)
        {
            return fail(ERROR_RESOURCE_TYPE_NOT_FOUND);
        }
        return callEach(names, wide, callback,
            name=>/** @type {number[]} */ ([forwarded(args, 0), forwarded(args, 1), name,
                forwarded(args, 3, true)]));
    };

    /**
     * EnumResourceTypes, either width: each type the image holds once, in the
     * order it lists them; ERROR_RESOURCE_DATA_NOT_FOUND for an image with none.
     *
     * @param {number[]} args @param {boolean} wide
     * @returns {number | Promise<number>}
     */
    const enumTypes = (args, wide)=>{
        const instance = address(args, 0);
        const callback = address(args, 1);
        if (!host.call || callback === 0)
        {
            return fail(ERROR_RESOURCE_DATA_NOT_FOUND);
        }
        /** @type {(number | string)[]} */
        const types = [];
        host.visitResources?.(instance, type=>{
            include(types, type);
            return true;
        });
        if (types.length === 0)
        {
            return fail(ERROR_RESOURCE_DATA_NOT_FOUND);
        }
        return callEach(types, wide, callback, type=>/** @type {number[]} */ (
            [forwarded(args, 0), type, forwarded(args, 2, true)]));
    };

    /**
     * A language of zero, MAKELANGID(LANG_NEUTRAL, SUBLANG_NEUTRAL), is none.
     *
     * @param {number} value
     */
    const languageOf = value=>((value & 0xffff) === 0 ? null : value & 0xffff);

    return {
        /**
         * The type before the name here, the other way round from
         * FindResourceA -- the one place in the API where the two orders sit
         * side by side. A language of zero, MAKELANGID(LANG_NEUTRAL, ...), is
         * "whatever is there"; any other is looked for as asked, which is how
         * a program with a string table per language picks its user's.
         */
        FindResourceExA: {
            sig: 'HRSRC FindResourceExA(HMODULE hModule, LPCSTR lpType, LPCSTR lpName, '
                + 'WORD wLanguage)',
            /** @param {number[]} args */
            handler: args=>find(address(args, 0), address(args, 1), address(args, 2),
                languageOf(args[3])),
        },

        FindResourceExW: {
            sig: 'HRSRC FindResourceExW(HMODULE hModule, LPCWSTR lpType, LPCWSTR lpName, '
                + 'WORD wLanguage)',
            /** @param {number[]} args */
            handler: args=>find(address(args, 0), address(args, 1), address(args, 2),
                languageOf(args[3]), true),
        },

        /**
         * The callback is handed the type and name exactly as the caller
         * passed them -- a pointer stays a pointer -- and each language in
         * turn until one of them answers FALSE. A program picks the string
         * table for its user's language this way, and a table it is never
         * shown is one it cannot pick.
         */
        EnumResourceLanguagesA: {
            sig: 'BOOL EnumResourceLanguagesA(HMODULE hModule, LPCSTR lpType, LPCSTR lpName, '
                + 'ENUMRESLANGPROCA lpEnumFunc, LONG_PTR lParam)',
            /** @param {number[]} args */
            handler: args=>enumLanguages(args, false),
        },

        EnumResourceLanguagesW: {
            sig: 'BOOL EnumResourceLanguagesW(HMODULE hModule, LPCWSTR lpType, LPCWSTR lpName, '
                + 'ENUMRESLANGPROCW lpEnumFunc, LONG_PTR lParam)',
            /** @param {number[]} args */
            handler: args=>enumLanguages(args, true),
        },

        EnumResourceTypesA: {
            sig: 'BOOL EnumResourceTypesA(HMODULE hModule, ENUMRESTYPEPROCA lpEnumFunc, '
                + 'LONG_PTR lParam)',
            /** @param {number[]} args */
            handler: args=>enumTypes(args, false),
        },

        EnumResourceTypesW: {
            sig: 'BOOL EnumResourceTypesW(HMODULE hModule, ENUMRESTYPEPROCW lpEnumFunc, '
                + 'LONG_PTR lParam)',
            /** @param {number[]} args */
            handler: args=>enumTypes(args, true),
        },

        /** FALSE when the callback stopped it early, as Windows answers. */
        EnumResourceNamesA: {
            sig: 'BOOL EnumResourceNamesA(HMODULE hModule, LPCSTR lpType, '
                + 'ENUMRESNAMEPROCA lpEnumFunc, LONG_PTR lParam)',
            /** @param {number[]} args */
            handler: args=>enumNames(args, false),
        },

        EnumResourceNamesW: {
            sig: 'BOOL EnumResourceNamesW(HMODULE hModule, LPCWSTR lpType, '
                + 'ENUMRESNAMEPROCW lpEnumFunc, LONG_PTR lParam)',
            /** @param {number[]} args */
            handler: args=>enumNames(args, true),
        },

        /**
         * Note the argument order: the name comes before the type, which is the
         * opposite of how the resource tree is walked and of how nearly every
         * caller reads. Swapping them finds nothing, silently.
         */
        FindResourceA: {
            sig: 'HRSRC FindResourceA(HMODULE hModule, LPCSTR lpName, LPCSTR lpType)',
            /** @param {number[]} args */
            handler: args=>find(address(args, 0), address(args, 2), address(args, 1), null),
        },

        FindResourceW: {
            sig: 'HRSRC FindResourceW(HMODULE hModule, LPCWSTR lpName, LPCWSTR lpType)',
            /** @param {number[]} args */
            handler: args=>find(address(args, 0), address(args, 2), address(args, 1), null, true),
        },

        SizeofResource: {
            sig: 'DWORD SizeofResource(HMODULE hModule, HRSRC hResInfo)',
            /** @param {number[]} args */
            handler: args=>host.resourceValue(address(args, 0), address(args, 1), true)
                ?? fail(ERROR_RESOURCE_DATA_NOT_FOUND),
        },

        /**
         * Nothing is loaded. The bytes came into memory with the image and have
         * not moved, so the HGLOBAL is their address -- on Win32 it always is,
         * and a program that reads through it without locking works there.
         */
        LoadResource: {
            sig: 'HGLOBAL LoadResource(HMODULE hModule, HRSRC hResInfo)',
            /** @param {number[]} args */
            handler: args=>{
                const resource = address(args, 1);
                if (resource === 0)
                {
                    return 0;
                }
                return host.resourceValue(address(args, 0), resource, false)
                    ?? fail(ERROR_RESOURCE_DATA_NOT_FOUND);
            },
        },

        /** The handle already is the pointer, so it comes back as it went in. */
        LockResource: {
            sig: 'LPVOID LockResource(HGLOBAL hResData)',
            /** @param {number[]} args */
            handler: args=>address(args, 0),
        },

        /**
         * Nothing was allocated, so nothing is released. Windows documents this
         * as obsolete and always succeeding for the same reason.
         */
        FreeResource: {
            sig: 'BOOL FreeResource(HGLOBAL hResData)',
            handler: ()=>1,
        },
    };
}
