/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `_locale_t`: a pair of pointers, to what the runtime knows of a locale and to its multibyte
 * page. The headers' inline functions read the first in place - the table of classes, the
 * longest character, the code page - so an object is laid out as its runtime's is. Only the C
 * locale is carried: every object points at the one description, and another name is refused.
 */

import { struct, write } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';
import { cdecl, twins } from './cdecl.js';
import { EINVAL } from './globals.js';
import { LOWER, UPPER } from './inguest.js';

/** Where a universal runtime's table keeps its own form of these functions. */
export const UNIVERSAL_LOCALES = Symbol('universal locales');

const LC_MAX = 5;
const LOCALE = struct([['INFO', 'ptr'], ['MULTIBYTE', 'ptr']]);
const CATEGORY = struct([['NAME', 'ptr'], ['WIDE_NAME', 'ptr'], [null, 'ptr', 2]]);

/** Visual C++ 2005's to 2013's `threadlocinfo`, as far as its headers reach. */
const INFO = struct([['REFERENCES', 'i32'], ['CODE_PAGE', 'u32'], ['COLLATE_PAGE', 'u32'],
    [null, 'u32', LC_MAX + 1], [null, 'u16', 3 * (LC_MAX + 1)],
    ['CATEGORIES', CATEGORY, LC_MAX + 1],
    ['C_LIKE', 'i32'], ['LONGEST', 'i32'], [null, 'ptr', 3], ['CONVENTIONS', 'ptr'],
    [null, 'ptr', 2], ['CLASSES', 'ptr'], ['LOWER_MAP', 'ptr'], ['UPPER_MAP', 'ptr'],
    [null, 'ptr']]);
/** The universal runtime's, whose headers read these three and no more. */
const UNIVERSAL_INFO = struct([['CLASSES', 'ptr'], ['LONGEST', 'i32'], ['CODE_PAGE', 'u32'],
    ['REFERENCES', 'i32']]);
const MULTIBYTE = struct([['REFERENCES', 'i32'], ['PAGE', 'i32'], ['DOUBLE_BYTE', 'i32'],
    [null, 'i32'], [null, 'u16', 6], ['TYPES', 'u8', 257], [null, 'u8', 256]]);

/** The thread's own hold on its locale and the process's. */
const HELD_BY_RUNTIME = 2;

/** @typedef {Object} LocaleObjectsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(code: number) => void} errno
 * @property {(api: string, name: string) => boolean} carried  Said when there is none.
 * @property {() => number} classes  The address of `_pctype`'s table.
 * @property {() => number} conventions  The address of localeconv's structure.
 * @property {{ page: () => number, table: () => Uint8Array }} page  `_setmbcp`'s.
 */

/**
 * @param {LocaleObjectsHost} host @param {boolean} [universal]
 * @returns {Record<string, any>}
 */
export function createLocaleObjects(host, universal = false){
    const { guest, allocate } = host;
    const [locale, info, multibyte] = [LOCALE, universal ? UNIVERSAL_INFO : INFO, MULTIBYTE]
        .map(layout=>layout.at(guest.pointerSize));

    /** @param {Uint8Array} bytes */
    const kept = bytes=>{
        const at = allocate(bytes.length);
        if (at !== 0)
        {
            guest.setBytes(at, bytes);
        }
        return at;
    };

    /** The one description; 0 until it is asked for. */
    let described = 0;
    let references = HELD_BY_RUNTIME;
    const description = ()=>{
        if (described === 0)
        {
            described = kept(new Uint8Array(info.SIZE));
            if (described !== 0)
            {
                write(guest, described, info, 'LONGEST', 1);
                write(guest, described, info, 'CLASSES', host.classes());
                if (!universal)
                {
                    describeWhole(described);
                }
            }
        }
        return described;
    };
    /** What the older headers read besides. @param {number} at */
    const describeWhole = at=>{
        const category = CATEGORY.at(guest.pointerSize);
        const name = kept(Uint8Array.of(0x43, 0));
        const wide = kept(Uint8Array.of(0x43, 0, 0, 0));
        // LC_ALL has no name of its own.
        for (let index = 1; index <= LC_MAX; index++)
        {
            const entry = at + info.CATEGORIES + index * category.SIZE;
            write(guest, entry, category, 'NAME', name);
            write(guest, entry, category, 'WIDE_NAME', wide);
        }
        write(guest, at, info, 'C_LIKE', 1);
        write(guest, at, info, 'CONVENTIONS', host.conventions());
        write(guest, at, info, 'LOWER_MAP', kept(LOWER));
        write(guest, at, info, 'UPPER_MAP', kept(UPPER));
    };

    /** The multibyte description of each page that was current when a locale was asked for.
     * @type {Map<number, number>} */
    const pages = new Map();
    const pageDescription = ()=>{
        const page = host.page.page();
        const known = pages.get(page) ?? 0;
        if (known !== 0)
        {
            return known;
        }
        const made = kept(new Uint8Array(multibyte.SIZE));
        if (made !== 0)
        {
            write(guest, made, multibyte, 'REFERENCES', 1);
            write(guest, made, multibyte, 'PAGE', page);
            write(guest, made, multibyte, 'DOUBLE_BYTE', DOUBLE_BYTE_PAGES.has(page) ? 1 : 0);
            guest.setBytes(made + multibyte.TYPES, host.page.table());
            pages.set(page, made);
        }
        return made;
    };

    /** @param {number} change */
    const count = change=>{
        references += change;
        write(guest, described, info, 'REFERENCES', references);
    };

    /** A new object, or 0 with no memory for it. */
    const made = ()=>{
        const first = description();
        const second = pageDescription();
        const object = first === 0 || second === 0 ? 0 : allocate(locale.SIZE);
        if (object !== 0)
        {
            write(guest, object, locale, 'INFO', first);
            write(guest, object, locale, 'MULTIBYTE', second);
            count(1);
        }
        return object;
    };

    /** @param {number} object */
    const released = object=>{
        if (object !== 0)
        {
            host.free(object);
            count(-1);
        }
        return 0;
    };

    /** The 2005 runtime's second names are the same functions. */
    const named = (/** @type {string} */ name, /** @type {(name: string) => any} */ make)=>
        [name, `_${name}`].map(each=>[each, make(each)]);
    return {
        ...Object.fromEntries([
            ...named('_get_current_locale', name=>cdecl(`_locale_t ${name}(void)`, made, 0)),
            ...named('_free_locale', name=>cdecl(`void ${name}(_locale_t locale)`,
                ([object])=>released(wholeAddress(object)), 0)),
        ]),
        ...twins({ ansi: guest.A, utf16: guest.W }, {
            '_create_locale _wcreate_locale': {
                sig: '_locale_t NAME(int category, const TCHAR *locale)',
                handler: (form, [category, name])=>createdBy(form, category, name) },
            '__create_locale': { sig: '_locale_t NAME(int category, const TCHAR *locale)',
                handler: (form, [category, name])=>createdBy(form, category, name) },
        }),
        ___mb_cur_max_l_func: cdecl('int ___mb_cur_max_l_func(_locale_t locale)', ()=>1, 1),
    };

    /**
     * @param {import('../common/text.js').Text} form @param {number} category
     * @param {number} name
     */
    function createdBy(form, category, name){
        const asked = form.optional(wholeAddress(name));
        if ((category >>> 0) > LC_MAX || asked === null)
        {
            host.errno(EINVAL);
            return 0;
        }
        return host.carried('_create_locale', asked) ? made() : 0;
    }
}

/** The Windows pages of two bytes a character. */
const DOUBLE_BYTE_PAGES = new Set([932, 936, 949, 950, 1361]);
