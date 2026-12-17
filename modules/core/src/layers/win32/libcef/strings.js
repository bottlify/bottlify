/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { compareGuestBytes } from '../../../system/port.js';
import { streamDecoder, utf8 as UTF8 } from '../../../system/text.js';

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
        ownDtor ||= host.register('cef_string.dtor', { convention: 'cdecl', sig: 'void dtor(void*)',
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

    /**
     * Finish the new string before freeing the old one. A UTF-8 set may
     * name bytes inside the string it is replacing.
     * @param {number} at @param {Uint8Array | number | string} source @param {number} length
     */
    const fill = (at, source, length)=>{
        if (!at)
        {
            return false;
        }
        // An invalid destination must not consume a heap block or call the destructor.
        guest.assertRange?.(at, STRING.SIZE, 'read');
        guest.assertRange?.(at, STRING.SIZE, 'write');
        const size = typeof source === 'number' ? length
            : typeof source === 'string' ? source.length * 2 : source.length;
        if (typeof source === 'number' && size)
        {
            guest.assertRange?.(source, size, 'read');
        }
        const str = host.allocate(size + 2);
        if (!str)
        {
            return false;
        }
        try
        {
            if (typeof source === 'number')
            {
                if (size)
                {
                    guest.copy(str, source, size, true);
                }
            }
            else if (typeof source === 'string')
            {
                guest.setText(str, source, true, source.length, false);
            }
            else
            {
                guest.setBytes(str, source);
            }
            guest.set16(str + size, 0);
            const own = dtor();
            clear(at);
            setString(at, [str, length, own]);
            return true;
        }
        catch (e){
            host.free(str);
            throw e;
        }
    };

    /** @type {ReturnType<typeof streamDecoder> | undefined} */
    let codec;
    /** @param {string} text @param {number} offset @param {Uint8Array} bytes */
    const append = (text, offset, bytes)=>
        text + (codec ??= streamDecoder()).decode(bytes);
    /** @param {number} address @param {number} count */
    const utf8At = (address, count)=>{
        if (!address || !count)
        {
            return '';
        }
        const size = count < 0 ? guest.stringByteLength(address, false) : count;
        try
        {
            const text = guest.foldBytes(address, size, append, '');
            return text + (codec?.end() ?? '');
        }
        catch (e){
            codec = undefined;
            throw e;
        }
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
            : utf8At(str, length);
    };

    /** @param {number} at @param {string} text @param {boolean} wide */
    const writeAs = (at, text, wide)=>{
        if (wide)
        {
            return fill(at, text, text.length);
        }
        const bytes = UTF8.encode(text);
        return fill(at, bytes, bytes.length);
    };

    /** A cef_string_t in the framework's own form. @param {number} at */
    const read = at=>readAs(at, !utf8);
    /** @param {number} at @param {string} text */
    const write = (at, text)=>writeAs(at, text, !utf8);

    /** @param {string} text @returns {number} a userfree string the program frees */
    const userfree = text=>{
        const at = host.allocate(STRING.SIZE);
        if (!at)
        {
            return 0;
        }
        let ready = false;
        try
        {
            guest.fill(at, 0, STRING.SIZE);
            ready = write(at, text);
            return ready ? at : 0;
        }
        finally
        {
            if (!ready)
            {
                host.free(at);
            }
        }
    };

    /** Lists, maps and multimaps by handle: a handle is a word of guest memory, whole. */
    /** @type {Map<number, string[] | [string, string][]>} */
    const collections = new Map();
    /** @param {string[] | [string, string][]} items */
    const collection = items=>{
        const at = host.allocate(4);
        if (at)
        {
            collections.set(at, items);
        }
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
     * @param {string} sig
     * @param {(args: number[]) => number | void} handler
     */
    const cdecl = (sig, handler)=>({ convention: /** @type {'cdecl'} */ ('cdecl'),
        sig, handler: (/** @type {number[]} */ args)=>handler(args) ?? 0 });

    const exports = {
        // The UTF-8 and UTF-16 forms a program's own code uses.
        cef_string_utf8_set: cdecl(
            'int cef_string_utf8_set(const char*, size_t, cef_string_utf8_t*, int)',
            ([src, length, output, copy])=>{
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
                const size = !src ? 0 : length < 0 ? guest.stringByteLength(src, false) : length;
                return fill(output, src, size) ? 1 : 0;
            }),
        cef_string_utf8_clear: cdecl('void cef_string_utf8_clear(cef_string_utf8_t*)',
            ([at])=>void clear(at)),
        cef_string_utf16_clear: cdecl('void cef_string_utf16_clear(cef_string_utf16_t*)',
            ([at])=>void clear(at)),
        // wchar_t is UTF-16 on Windows: the wide form is the UTF-16 one (an older
        // framework's program names it so).
        cef_string_wide_clear: cdecl('void cef_string_wide_clear(cef_string_wide_t*)',
            ([at])=>void clear(at)),
        cef_string_utf8_cmp: cdecl(
            'int cef_string_utf8_cmp(const cef_string_utf8_t*, const cef_string_utf8_t*)',
            ([a, b])=>{
                const left = guest.ptr(a + STRING.str);
                const right = guest.ptr(b + STRING.str);
                const m = left ? guest.ptr(a + STRING.length) : 0;
                const n = right ? guest.ptr(b + STRING.length) : 0;
                return compareGuestBytes(guest.foldBytes, left, right, Math.min(m, n))
                    || Math.sign(m - n);
            }),
        cef_string_wide_to_utf8: cdecl(
            'int cef_string_wide_to_utf8(const wchar_t*, size_t, cef_string_utf8_t*)',
            ([src, length, output])=>{
                const bytes = UTF8.encode(guest.text(src, true, length * 2, true));
                return fill(output, bytes, bytes.length) ? 1 : 0;
            }),
        cef_string_utf8_to_utf16: cdecl(
            'int cef_string_utf8_to_utf16(const char*, size_t, cef_string_utf16_t*)',
            ([src, length, output])=>{
                return writeAs(output, utf8At(src, length), true) ? 1 : 0;
            }),
        cef_string_utf8_to_wide: cdecl(
            'int cef_string_utf8_to_wide(const char*, size_t, cef_string_wide_t*)',
            ([src, length, output])=>{
                return writeAs(output, utf8At(src, length), true) ? 1 : 0;
            }),
        cef_string_userfree_utf8_free: cdecl(
            'void cef_string_userfree_utf8_free(cef_string_utf8_t*)',
            ([at])=>{
                if (at)
                {
                    clear(at);
                    host.free(at);
                }
            }),
        cef_string_userfree_utf16_free: cdecl(
            'void cef_string_userfree_utf16_free(cef_string_utf16_t*)',
            ([at])=>{
                if (at)
                {
                    clear(at);
                    host.free(at);
                }
            }),

        cef_string_list_alloc: cdecl('void* cef_string_list_alloc(void)', ()=>collection([])),
        cef_string_list_free: cdecl('void cef_string_list_free(void*)',
            ([handle])=>void drop(handle)),
        cef_string_list_size: cdecl('size_t cef_string_list_size(void*)',
            ([handle])=>list(handle).length),
        cef_string_list_value: cdecl('int cef_string_list_value(void*, size_t, cef_string_t*)',
            ([handle, index, value])=>{
                const item = list(handle)[index >>> 0];
                if (item === undefined)
                {
                    return 0;
                }
                return write(value, item) ? 1 : 0;
            }),
        cef_string_list_append: cdecl('void cef_string_list_append(void*, const cef_string_t*)',
            ([handle, value])=>void list(handle).push(read(value))),
        cef_string_list_copy: cdecl('void* cef_string_list_copy(void*)',
            ([handle])=>collection([...list(handle)])),

        cef_string_map_alloc: cdecl('void* cef_string_map_alloc(void)', ()=>collection([])),
        cef_string_map_free: cdecl('void cef_string_map_free(void*)',
            ([handle])=>void drop(handle)),
        cef_string_map_size: cdecl('size_t cef_string_map_size(void*)',
            ([handle])=>map(handle).length),
        cef_string_map_key: cdecl('int cef_string_map_key(void*, size_t, cef_string_t*)',
            ([handle, index, out])=>{
                const pair = map(handle)[index >>> 0];
                if (!pair)
                {
                    return 0;
                }
                return write(out, pair[0]) ? 1 : 0;
            }),
        cef_string_map_value: cdecl('int cef_string_map_value(void*, size_t, cef_string_t*)',
            ([handle, index, out])=>{
                const pair = map(handle)[index >>> 0];
                if (!pair)
                {
                    return 0;
                }
                return write(out, pair[1]) ? 1 : 0;
            }),
        cef_string_map_append: cdecl(
            'int cef_string_map_append(void*, const cef_string_t*, const cef_string_t*)',
            ([handle, key, value])=>{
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
        utf8At,
    };
}
