/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { utf16 } from '../common/utf16.js';
import { utf8 as UTF8 } from '../../../system/text.js';

/**
 * The framework's strings, lists and maps.
 *
 * cef_string_t is whichever form the framework was built with -- UTF-16 by
 * default (`cef_string_utf16_t`: char16_t* str, size_t length, void
 * (*dtor)(char16_t*)), UTF-8 (the same shape over bytes) in a build made with
 * CEF_STRING_TYPE_UTF8, which a program shows by setting its strings with
 * cef_string_utf8_set before handing them over; a string this library fills
 * is its own copy with its own destructor, one the program fills is read and
 * left alone. A userfree string is such a
 * structure allocated here, which the program frees through the library. A
 * list, map or multimap is a handle the program never looks inside.
 */

/** cef_string_*_t: str, length, dtor. */
const CEF_STRING = struct([['str', 'ptr'], ['length', 'ptr'], ['dtor', 'ptr']]);

/**
 * @typedef {Object} CefStringsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(name: string, fn: { convention: 'cdecl', argBytes?: number, sig?: string,
 *     handler: (args: number[]) => any }) => number} register
 */

/**
 * @param {CefStringsHost} host
 * @param {{ utf8?: boolean }} [form]  Whether cef_string_t is the UTF-8 form.
 */
export function createCefStrings(host, { utf8 = false } = {}){
    const { guest } = host;
    const STRING = CEF_STRING.at(guest.pointerSize);
    /** A string's three fields. @param {number} at @param {number[]} values */
    const setString = (at, [str, length, own])=>{
        guest.setPtr(at + STRING.str, str);
        guest.setPtr(at + STRING.length, length);
        guest.setPtr(at + STRING.dtor, own);
    };

    /** The destructor every string this library fills carries: it frees the buffer. */
    let ownDtor = 0;
    const dtor = ()=>{
        ownDtor ||= host.register('cef_string.dtor', { convention: 'cdecl', argBytes: 4,
            handler: ([str])=>{
                if (str)
                {
                    host.free(str);
                }
                return 0;
            } });
        return ownDtor;
    };

    /** @param {number} at  A cef_string_*_t; what it held, freed when it is ours. */
    const clear = at=>{
        if (!at)
        {
            return;
        }
        const str = guest.ptr(at + STRING.str);
        if (str !== 0 && guest.ptr(at + STRING.dtor) === ownDtor && ownDtor !== 0)
        {
            host.free(str);
        }
        guest.fill(at, 0, STRING.SIZE);
    };

    /** @param {number} at @param {Uint8Array} bytes @param {number} length  In units. */
    const fill = (at, bytes, length)=>{
        clear(at);
        const str = host.allocate(bytes.length + 2);
        guest.setBytes(str, bytes);
        guest.set16(str + bytes.length, 0);
        setString(at, [str, length, dtor()]);
    };

    /**
     * A cef_string_utf16_t's text or, wide false, a cef_string_utf8_t's.
     *
     * @param {number} at @param {boolean} wide
     */
    const readAs = (at, wide)=>{
        if (!at)
        {
            return '';
        }
        const str = guest.ptr(at + STRING.str);
        const length = guest.ptr(at + STRING.length);
        if (str === 0 || length === 0)
        {
            return '';
        }
        return wide ? guest.text(str, true, length * 2, true)
            : UTF8.decode(guest.view(str, length));
    };

    /** @param {number} at @param {string} text @param {boolean} wide */
    const writeAs = (at, text, wide)=>{
        if (wide)
        {
            fill(at, utf16(text), text.length);
            return;
        }
        const bytes = UTF8.encode(text);
        fill(at, bytes, bytes.length);
    };

    /** A cef_string_t in the framework's own form. @param {number} at */
    const read = at=>readAs(at, !utf8);
    /** @param {number} at @param {string} text */
    const write = (at, text)=>writeAs(at, text, !utf8);

    /** @param {string} text @returns {number} a userfree string the program frees */
    const userfree = text=>{
        const at = host.allocate(STRING.SIZE);
        guest.fill(at, 0, STRING.SIZE);
        write(at, text);
        return at;
    };

    // A copy: TextDecoder refuses shared memory, and a set may free its own source first.
    /** @param {number} address @param {number} count  Bytes, or up to the NUL when -1. */
    const bytesAt = (address, count)=>{
        if (!address)
        {
            return new Uint8Array(0);
        }
        return count >= 0 ? guest.snapshot(address, count)
            : guest.stringBytes(address, false).slice();
    };

    /** Lists, maps and multimaps by handle: a handle is a word of guest memory, whole. */
    /** @type {Map<number, string[] | [string, string][]>} */
    const collections = new Map();
    /** @param {string[] | [string, string][]} items */
    const collection = items=>{
        const at = host.allocate(4);
        collections.set(at, items);
        return at;
    };
    /** @param {number} handle */
    const list = handle=>/** @type {string[]} */ (collections.get(handle) ?? []);
    /** @param {number} handle */
    const map = handle=>/** @type {[string, string][]} */ (collections.get(handle) ?? []);
    /** @param {number} handle */
    const drop = handle=>{
        if (collections.delete(handle))
        {
            host.free(handle);
        }
    };

    /**
     * @param {number} argBytes
     * @param {(args: number[]) => number | void} handler
     */
    const cdecl = (argBytes, handler)=>({ convention: /** @type {'cdecl'} */ ('cdecl'),
        argBytes, handler: (/** @type {number[]} */ args)=>handler(args) ?? 0 });

    const exports = {
        // The UTF-8 and UTF-16 forms a program's own code uses.
        cef_string_utf8_set: cdecl(16, ([src, length, output, copy])=>{
            if (!output)
            {
                return 0;
            }
            if (copy === 0)
            {
                clear(output);
                setString(output, [src, length, 0]);
                return 1;
            }
            fill(output, bytesAt(src, length), length);
            return 1;
        }),
        cef_string_utf8_clear: cdecl(4, ([at])=>void clear(at)),
        cef_string_utf16_clear: cdecl(4, ([at])=>void clear(at)),
        // wchar_t is UTF-16 on Windows: the wide form is the UTF-16 one (an older
        // framework's program names it so).
        cef_string_wide_clear: cdecl(4, ([at])=>void clear(at)),
        cef_string_utf8_cmp: cdecl(8, ([a, b])=>{
            /** @param {number} at */
            const bytesOf = at=>bytesAt(guest.ptr(at + STRING.str), guest.ptr(at + STRING.length));
            const left = bytesOf(a);
            const right = bytesOf(b);
            for (let i = 0; i < Math.min(left.length, right.length); i++)
            {
                if (left[i] !== right[i])
                {
                    return left[i] < right[i] ? -1 : 1;
                }
            }
            return Math.sign(left.length - right.length);
        }),
        cef_string_wide_to_utf8: cdecl(12, ([src, length, output])=>{
            const bytes = UTF8.encode(guest.text(src, true, length * 2, true));
            fill(output, bytes, bytes.length);
            return 1;
        }),
        cef_string_utf8_to_utf16: cdecl(12, ([src, length, output])=>{
            writeAs(output, UTF8.decode(bytesAt(src, length)), true);
            return 1;
        }),
        cef_string_utf8_to_wide: cdecl(12, ([src, length, output])=>{
            writeAs(output, UTF8.decode(bytesAt(src, length)), true);
            return 1;
        }),
        cef_string_userfree_utf8_free: cdecl(4, ([at])=>{
            if (at)
            {
                clear(at);
                host.free(at);
            }
        }),
        cef_string_userfree_utf16_free: cdecl(4, ([at])=>{
            if (at)
            {
                clear(at);
                host.free(at);
            }
        }),

        cef_string_list_alloc: cdecl(0, ()=>collection([])),
        cef_string_list_free: cdecl(4, ([handle])=>void drop(handle)),
        cef_string_list_size: cdecl(4, ([handle])=>list(handle).length),
        cef_string_list_value: cdecl(12, ([handle, index, value])=>{
            const item = list(handle)[index >>> 0];
            if (item === undefined)
            {
                return 0;
            }
            write(value, item);
            return 1;
        }),
        cef_string_list_append: cdecl(8, ([handle, value])=>void list(handle).push(read(value))),
        cef_string_list_copy: cdecl(4, ([handle])=>collection([...list(handle)])),

        cef_string_map_alloc: cdecl(0, ()=>collection([])),
        cef_string_map_free: cdecl(4, ([handle])=>void drop(handle)),
        cef_string_map_size: cdecl(4, ([handle])=>map(handle).length),
        cef_string_map_key: cdecl(12, ([handle, index, out])=>{
            const pair = map(handle)[index >>> 0];
            if (!pair)
            {
                return 0;
            }
            write(out, pair[0]);
            return 1;
        }),
        cef_string_map_value: cdecl(12, ([handle, index, out])=>{
            const pair = map(handle)[index >>> 0];
            if (!pair)
            {
                return 0;
            }
            write(out, pair[1]);
            return 1;
        }),
        cef_string_map_append: cdecl(12, ([handle, key, value])=>{
            map(handle).push([read(key), read(value)]);
            return 1;
        }),
    };
    // A multimap is the same list of pairs, keys allowed twice.
    const multimap = Object.fromEntries(['alloc', 'free', 'size', 'key', 'value', 'append']
        .map(op=>[`cef_string_multimap_${op}`,
            /** @type {Record<string, any>} */ (exports)[`cef_string_map_${op}`]]));

    return {
        exports: { ...exports, ...multimap },
        read,
        write,
        userfree,
        /** @param {string[]} items */
        fillList: (/** @type {number} */ handle, /** @type {string[]} */ items)=>{
            list(handle).push(...items);
        },
        /** @param {number} handle @param {[string, string][]} pairs */
        fillMap: (handle, pairs)=>{
            map(handle).push(...pairs);
        },
        /** @param {number} address @param {number} count */
        bytesAt,
    };
}
