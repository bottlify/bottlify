/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `_locale_t`: a pair of pointers, to what the runtime knows of a locale and to its multibyte
 * page. The headers' inline functions read the first in place - the table of classes, the
 * longest character, the code page - so an object is laid out as its runtime's is. A named one
 * is described by its page: the classes of its bytes, their case, its multibyte table. Of the
 * functions that take one the conversions of strings go by that page and the rest are the C
 * locale's, which is said as it is made (decision A369).
 */

import { struct, write } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16 } from '../common/utf16.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { cdecl, twins } from './cdecl.js';
import { EINVAL } from './globals.js';
import { LOWER, UPPER } from './inguest.js';
import { namedLocale } from './locale-names.js';
import { createMultiBytePage } from './mbcs.js';
import { createLocaleConversions } from './mbstate.js';

/** Where a universal runtime's table keeps its own form of these functions. */
export const UNIVERSAL_LOCALES = Symbol('universal locales');

const LC_MAX = 5;
const LC_ALL = 0;
const LC_COLLATE = 1;
const LC_CTYPE = 2;
const C_NAME = 'C';
const LOCALE = struct([['INFO', 'ptr'], ['MULTIBYTE', 'ptr']]);
const IDENTITY = struct([['LANGUAGE', 'u16'], ['COUNTRY', 'u16'], ['PAGE', 'u16']]);
const CATEGORY = struct([['NAME', 'ptr'], ['WIDE_NAME', 'ptr'], [null, 'ptr', 2]]);

/** Visual C++ 2005's to 2013's `threadlocinfo`, as far as its headers reach. */
const INFO = struct([['REFERENCES', 'i32'], ['CODE_PAGE', 'u32'], ['COLLATE_PAGE', 'u32'],
    ['HANDLES', 'u32', LC_MAX + 1], ['IDENTITIES', IDENTITY, LC_MAX + 1],
    ['CATEGORIES', CATEGORY, LC_MAX + 1],
    ['C_LIKE', 'i32'], ['LONGEST', 'i32'], [null, 'ptr', 3], ['CONVENTIONS', 'ptr'],
    ['TYPES_REFERENCES', 'ptr'], ['TYPES', 'ptr'], ['CLASSES', 'ptr'], ['LOWER_MAP', 'ptr'],
    ['UPPER_MAP', 'ptr'], [null, 'ptr']]);
/** The universal runtime's, whose headers read these three and no more. */
const UNIVERSAL_INFO = struct([['CLASSES', 'ptr'], ['LONGEST', 'i32'], ['CODE_PAGE', 'u32'],
    ['REFERENCES', 'i32']]);
const MULTIBYTE = struct([['REFERENCES', 'i32'], ['PAGE', 'i32'], ['DOUBLE_BYTE', 'i32'],
    [null, 'i32'], [null, 'u16', 6], ['TYPES', 'u8', 257], [null, 'u8', 256]]);

/** A page's tables in their block (`byteTables`): the count, EOF's class, the bytes' own. */
const TYPES_AT = 4;
const CLASSES_AT = TYPES_AT + 2;
const LOWER_AT = CLASSES_AT + 256 * 2;
const UPPER_AT = LOWER_AT + 256;
const TABLES_BYTES = UPPER_AT + 256;
/** CT_CTYPE1's bits a table of the runtime's has, and its own for a lead byte. */
const BYTE_CLASSES = 0x1ff;
const LEAD_CLASS = 0x8000;
const WC_NO_BEST_FIT_CHARS = 0x400;

/** The thread's own hold on its locale and the process's. */
const HELD_BY_RUNTIME = 2;

/** @typedef {import('./mbstate.js').Page} Page */
/** `classes`, `conventions`: where `_pctype`'s table and localeconv's structure are. `plain`: a
 * function without its locale.
 * @typedef {{ guest: import('../common/guest.js').Guest, allocate: (bytes: number) => number,
 *     free: (address: number) => void, errno: (code: number) => void, pageOf: (page: number) =>
 *     Page | null, said: (api: string, detail: string) => void, classesOf: (text: string) =>
 *     Uint16Array, plain: (name: string) => (args: number[]) => number, classes: () => number,
 *     conventions: () => number, page: ReturnType<typeof createMultiBytePage> }} LocaleObjectsHost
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

    /** The descriptions made, by category and name: kept while the process lives, as few as the
     * names it uses. @type {Map<string, number>} */
    const described = new Map();
    /** @param {number} category @param {import('./locale-names.js').NamedLocale | null} named */
    const description = (category, named)=>{
        const key = named ? `${category} ${named.name}` : C_NAME;
        const known = described.get(key) ?? 0;
        const at = known || kept(new Uint8Array(info.SIZE));
        if (known === 0 && at !== 0)
        {
            write(guest, at, info, 'LONGEST', 1);
            write(guest, at, info, 'CLASSES', host.classes());
            write(guest, at, info, 'REFERENCES', named ? 0 : HELD_BY_RUNTIME);
            if (!universal)
            {
                describeWhole(at);
            }
            if (named && !describeNamed(at, category, named))
            {
                return 0;
            }
            described.set(key, at);
        }
        return at;
    };
    /**
     * What is a named locale's own; false with no memory for it.
     *
     * @param {number} at @param {number} category
     * @param {import('./locale-names.js').NamedLocale} named
     */
    const describeNamed = (at, category, named)=>{
        const has = (/** @type {number} */ one)=>category === LC_ALL || category === one;
        const page = /** @type {Page} */ (host.pageOf(named.page));
        const bytes = has(LC_CTYPE) ? byteTables(page) : null;
        const tables = bytes ? kept(bytes) : 0;
        if (bytes)
        {
            if (tables === 0)
            {
                return false;
            }
            write(guest, at, info, 'CODE_PAGE', named.page);
            write(guest, at, info, 'LONGEST', page.maxCharSize);
            write(guest, at, info, 'CLASSES', tables + CLASSES_AT);
        }
        if (universal)
        {
            return true;
        }
        const names = [kept(encodeAnsi(`${named.name}\0`)), kept(utf16(`${named.name}\0`))];
        if (names.includes(0))
        {
            return false;
        }
        if (bytes)
        {
            write(guest, at, info, 'TYPES_REFERENCES', tables);
            write(guest, at, info, 'TYPES', tables + TYPES_AT);
            write(guest, at, info, 'LOWER_MAP', tables + LOWER_AT);
            write(guest, at, info, 'UPPER_MAP', tables + UPPER_AT);
        }
        write(guest, at, info, 'C_LIKE', 0);
        if (has(LC_COLLATE))
        {
            write(guest, at, info, 'COLLATE_PAGE', named.page);
        }
        const entry = CATEGORY.at(guest.pointerSize);
        const identity = IDENTITY.at(guest.pointerSize);
        for (let one = 1; one <= LC_MAX; one++)
        {
            if (has(one))
            {
                guest.set32(at + info.HANDLES + one * 4, named.lcid);
                const id = at + info.IDENTITIES + one * identity.SIZE;
                write(guest, id, identity, 'LANGUAGE', named.lcid);
                write(guest, id, identity, 'COUNTRY', named.lcid);
                write(guest, id, identity, 'PAGE', named.page);
                write(guest, at + info.CATEGORIES + one * entry.SIZE, entry, 'NAME', names[0]);
                write(guest, at + info.CATEGORIES + one * entry.SIZE, entry, 'WIDE_NAME', names[1]);
            }
        }
        return true;
    };
    /**
     * A page's tables in one block: a count, the classes from EOF's on, and each byte's lower and
     * upper case. A lead byte is of its own class and has no case.
     *
     * @param {Page} page
     */
    const byteTables = page=>{
        const block = new Uint8Array(TABLES_BYTES);
        const view = new DataView(block.buffer);
        view.setInt32(0, 1, true);
        for (let byte = 0; byte < 256; byte++)
        {
            const lead = page.isLead(byte);
            const text = lead ? null : page.decode(Uint8Array.of(byte), true);
            view.setUint16(CLASSES_AT + byte * 2, lead ? LEAD_CLASS
                : text === null ? 0 : host.classesOf(text)[0] & BYTE_CLASSES, true);
            const cased = (/** @type {string | null} */ to)=>{
                const back = to?.length === 1 ? page.encode(to, WC_NO_BEST_FIT_CHARS, null) : null;
                return back?.bytes.length === 1 && !back.usedDefault(1) ? back.bytes[0] : byte;
            };
            block[LOWER_AT + byte] = cased(text && text.toLowerCase());
            block[UPPER_AT + byte] = cased(text && text.toUpperCase());
        }
        return block;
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
    /** @param {ReturnType<typeof createMultiBytePage>} from */
    const pageDescription = from=>{
        const page = from.page();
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
            guest.setBytes(made + multibyte.TYPES, from.table());
            pages.set(page, made);
        }
        return made;
    };

    /** An object's hold on its description, one more or one less. @param {number} at */
    const count = (at, /** @type {number} */ change)=>
        write(guest, at, info, 'REFERENCES', guest.i32(at + info.REFERENCES) + change);

    /**
     * A new object, or 0 with no memory for it.
     * @param {number} [category] @param {import('./locale-names.js').NamedLocale | null} [named]
     */
    const made = (category = LC_ALL, named = null)=>{
        const its = named ? createMultiBytePage() : host.page;
        if (named)
        {
            its.select(named.page);
        }
        const first = description(category, named);
        const second = pageDescription(its);
        const object = first === 0 || second === 0 ? 0 : allocate(locale.SIZE);
        if (object !== 0)
        {
            write(guest, object, locale, 'INFO', first);
            write(guest, object, locale, 'MULTIBYTE', second);
            count(first, 1);
        }
        return object;
    };

    /** @param {number} object */
    const released = object=>{
        if (object !== 0)
        {
            count(guest.ptr(object + locale.INFO), -1);
            host.free(object);
        }
        return 0;
    };

    /** The 2005 runtime's second names are the same functions. */
    const named = (/** @type {string} */ name, /** @type {(name: string) => any} */ make)=>
        [name, `_${name}`].map(each=>[each, make(each)]);
    return {
        ...Object.fromEntries([
            ...named('_get_current_locale', name=>cdecl(`_locale_t ${name}(void)`, ()=>made(), 0)),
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
        ___mb_cur_max_l_func: cdecl('int ___mb_cur_max_l_func(_locale_t locale)', ([object])=>
            (wholeAddress(object) === 0 ? 1
                : guest.i32(guest.ptr(wholeAddress(object) + locale.INFO) + info.LONGEST)), 1),
        ...createLocaleConversions({ guest, errno: host.errno, plain: host.plain,
            pageOf: object=>(object === 0 ? null
                : host.pageOf(guest.u32(guest.ptr(object + locale.INFO) + info.CODE_PAGE))) }),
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
        if (asked === '' || asked === C_NAME)
        {
            return made();
        }
        const found = namedLocale(asked, host.pageOf, universal);
        host.said('_create_locale', found ? `"${found.name}" converts text by its page; what else`
            + ' is asked by it is answered as in the "C" locale'
            : `there is no locale "${asked}", or no page of its`);
        return found ? made(category >>> 0, found) : 0;
    }
}

/** The Windows pages of two bytes a character. */
const DOUBLE_BYTE_PAGES = new Set([932, 936, 949, 950, 1361]);
