/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * shlwapi - the path helpers, and the colour-space pair a colour picker uses;
 * the rest of the path functions, the string and URL functions and the
 * registry helpers that read a value as something else are in `path.js`,
 * `strings.js`, `url.js` and `registry.js`.
 *
 * Pure string functions over the caller's own buffer. Some answer with a
 * pointer into that buffer rather than a copy, so what is returned is an
 * address computed from where the text was read, never the text itself.
 */

import { encodeAnsi } from '../kernel32/locale.js';
import { createForwards } from './forwards.js';
import { MAX_PATH, canonical, compactPath, createPathFunctions, extensionIndex, isSeparator,
    rootOf, statPath }
    from './path.js';
import { createDataBlockFunctions } from './datablocks.js';
import { createOrdinalFunctions } from './ordinals.js';
import { createRegistryHelpers } from './registry.js';
import { createUsKeyFunctions } from './uskey.js';
import { createCharacterFunctions } from './characters.js';
import { createUiFunctions } from './ui.js';
import { createStreams } from './stream.js';
import { createStringFunctions } from './strings.js';
import { createWidths } from './text.js';
import { createUrlFunctions } from './url.js';
import { createRefusals } from '../common/refusal.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';
import { signed } from '../../../system/signature.js';

/** As long as a path a program hands these may be, terminator included. */
const MAX_LENGTH = 0x1000;

const FILE_ATTRIBUTE_DIRECTORY = 0x10;

const ERROR_SUCCESS = 0;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const REG_EXPAND_SZ = 2;
const MAXIMUM_ALLOWED = 0x02000000;
/** RegGetValue's restriction to a string, an expandable one expanded. */
const RRF_RT_REG_SZ = 0x2;
const ERROR_KEY_HAS_CHILDREN = 1020;
const KEY_READ = 0x20019;

const S_OK = 0;
const S_FALSE = 1;
const E_INVALIDARG = 0x80070057;
/** PathMatchSpecEx's flags. */
const PMSF_MULTIPLE = 0x1;
const PMSF_DONT_STRIP_SPACES = 0x10000;

/**
 * Hue, luminance and saturation each run from 0 to 240 here, against 255 for
 * a colour channel. A grey has no hue and is given two thirds of the way
 * round, which is what the colour dialog shows for one.
 */
const HLSMAX = 240;
const RGBMAX = 255;
const HUE_UNDEFINED = HLSMAX * 2 / 3;

/** StrToIntEx and StrToInt64Ex read a 0x number only when asked. */
const STIF_SUPPORT_HEX = 0x1;

/**
 * The number a string starts with, as StrToIntEx and StrToInt64Ex read it:
 * spaces, tabs and line feeds skipped -- no other white space, and no
 * no-break space -- then one sign and decimal digits, or with STIF_SUPPORT_HEX
 * a 0x and hexadecimal digits, which take no sign. Only ASCII digits count,
 * whatever other scripts call a digit. As 64 bits, a longer number wrapping;
 * null when no digit is where one has to be.
 *
 * @param {string} text @param {number} flags
 * @returns {bigint | null}
 */
const leadingInteger = (text, flags)=>{
    let at = 0;
    while (text[at] === ' ' || text[at] === '\t' || text[at] === '\n')
    {
        at++;
    }
    const negative = text[at] === '-';
    if (negative || text[at] === '+')
    {
        at++;
    }
    if ((flags & STIF_SUPPORT_HEX) !== 0 && text[at] === '0'
        && (text[at + 1] === 'x' || text[at + 1] === 'X'))
    {
        const hex = /^[0-9A-Fa-f]+/.exec(text.slice(at + 2));
        return hex ? BigInt.asIntN(64, BigInt(`0x${hex[0]}`)) : null;
    }
    const digits = /^[0-9]+/.exec(text.slice(at));
    if (!digits)
    {
        return null;
    }
    const magnitude = BigInt(digits[0]);
    return BigInt.asIntN(64, negative ? -magnitude : magnitude);
};

/**
 * DllGetVersion's answer for a library of the given version. The caller says
 * which structure it passed by its first field -- DLLVERSIONINFO, 20 bytes, or
 * DLLVERSIONINFO2, 32, which adds flags and the whole version as one 64-bit
 * number -- and any other size is an invalid argument, as is no structure.
 *
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} info
 * @param {[number, number, number, number]} version  major, minor, build, QFE
 * @returns {number} an HRESULT
 */
function answerDllVersion(guest, info, [major, minor, build, qfe]){
    if (info === 0)
    {
        return E_INVALIDARG;
    }
    const size = guest.u32(info);
    if (size !== 20 && size !== 32)
    {
        return E_INVALIDARG;
    }
    const DLLVER_PLATFORM_NT = 2;
    // With DLLVERSIONINFO2's dwFlags zero and its ullVersion after.
    guest.set32s(info + 4, size === 32
        ? [major, minor, build, DLLVER_PLATFORM_NT, 0, (build << 16 | qfe) >>> 0,
            (major << 16 | minor) >>> 0]
        : [major, minor, build, DLLVER_PLATFORM_NT]);
    return S_OK;
}

/** The shlwapi of Windows XP Service Pack 3: 6.0.2900.5512, as its shell's. */
const SHLWAPI_VERSION = /** @type {[number, number, number, number]} */ ([6, 0, 2900, 5512]);

/**
 * @typedef {Object} ShlwapiHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {4 | 8} [pointerSize]  8 in a 64-bit process: its STATSTG is wider.
 * @property {{ stat(path: string): { exists: boolean, isDirectory: boolean } | null,
 *     list?(path: string): unknown[] }} [files]
 *           The volume, for the functions that ask what a path names. Absent,
 *           every path names nothing.
 * @property {(path: string) => string} [fullPath]
 *           A path made absolute against the current directory, as the file
 *           functions make it.
 * @property {() => Record<string, { handler: (args: number[]) => any }>} [advapi32]
 *           advapi32's exports, for the registry helpers -- read when called, so
 *           an HKEY the program holds names the key it does there. Absent, those
 *           helpers answer ERROR_CALL_NOT_IMPLEMENTED.
 * @property {(address: number) => { base: number, size: number } | null} [regionAt]
 *           The region an address sits in: a `va_list` is read no further than its end.
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 *           Guest memory for the handle and counts a helper asks advapi32 for.
 * @property {(library: string, use: (exports: any) => any) => any} [arrived]  What `use`
 *     makes of another library's exports, waited for where it is not here yet
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }> | undefined}
 *     [library]  Another library's exports, for the exports that are only another library's
 *           function under a number (`forwards.js`). Absent, those are not bound.
 * @property {(hdc: number, text: string) => number} [textWidth]
 *           A text's width in pixels in a device context's font, the
 *           screen's for a null context: what PathCompactPath fits a path by.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(code: number) => void} [setLastError]
 *           For the calls that set one: PathCanonicalize refusing a missing
 *           argument. Absent, the last error is left as it was.
 * @property {(steps: Generator<{ entry: number, args: number[] }, any, number>) => any} [drive]
 *           Runs a handler's calls into the guest: the COM helpers call
 *           methods of the program's own objects. Absent, they answer E_NOTIMPL.
 * @property {(object: any, iid: string) => number} [publish]
 *           Hands the program an object of shlwapi's own, as a pointer: the
 *           streams of SHCreateStreamOnFile and SHCreateMemStream.
 */

/**
 * PathCombine's answer, or null when there is none: both parts missing, or a
 * result that would not fit MAX_PATH. A file with a drive or a share of its
 * own stands alone, one that starts with a backslash starts at the
 * directory's root, and anything else goes under the directory.
 *
 * @param {string | null} directory @param {string | null} file
 * @returns {string | null}
 */
const combine = (directory, file)=>{
    if (directory === null && file === null)
    {
        return null;
    }
    let joined;
    if (file === null || file === '')
    {
        joined = directory ?? '';
    }
    else if (/^[A-Za-z]:/.test(file) || file.startsWith('\\\\'))
    {
        joined = file;
    }
    else if (file.startsWith('\\'))
    {
        joined = directory ? rootOf(directory) + file.slice(1) : file;
    }
    else if (!directory)
    {
        joined = file;
    }
    else
    {
        joined = directory.endsWith('\\') ? directory + file : `${directory}\\${file}`;
    }
    const result = joined.length < MAX_PATH ? canonical(joined) : null;
    return result !== null && result.length < MAX_PATH ? result : null;
};

/**
 * Where PathFindFileName's answer starts: past the last separator or drive
 * colon that has something after it.
 *
 * @param {string} path
 */
const fileNameStart = path=>{
    let start = 0;
    for (let at = 0; at + 1 < path.length; at++)
    {
        if (isSeparator(path[at]) || path[at] === ':')
        {
            start = at + 1;
        }
    }
    return start;
};

/**
 * A DOS wildcard match of a whole string, without regard to case: `*` any run
 * of characters, `?` any one.
 *
 * @param {string} text @param {string} mask
 */
const wildcard = (text, mask)=>{
    const t = text.toLowerCase();
    const m = mask.toLowerCase();
    let ti = 0;
    let mi = 0;
    let star = -1;
    let resume = 0;
    while (ti < t.length)
    {
        if (mi < m.length && (m[mi] === '?' || m[mi] === t[ti]))
        {
            ti++;
            mi++;
        }
        else if (mi < m.length && m[mi] === '*')
        {
            star = mi++;
            resume = ti;
        }
        else if (star >= 0)
        {
            mi = star + 1;
            ti = ++resume;
        }
        else
        {
            return false;
        }
    }
    while (m[mi] === '*')
    {
        mi++;
    }
    return mi === m.length;
};

/**
 * PathMatchSpec: the whole path against each mask of a `;`-separated list,
 * leading spaces of each mask skipped and trailing ones kept. `*.*` is every
 * file, a name without a dot included, as in a directory search.
 *
 * @param {string} path @param {string} spec
 */
const matchesSpec = (path, spec)=>spec.split(';').some(item=>{
    const mask = item.replace(/^ +/, '');
    return mask === '*.*' || wildcard(path, mask);
});

/**
 * A component of a colour on the 0..240 scale from the two values that
 * bracket it and where its hue falls, in HLSMAX units.
 *
 * @param {number} low @param {number} high @param {number} hue
 */
const hueToChannel = (low, high, hue)=>{
    const at = hue < 0 ? hue + HLSMAX : hue > HLSMAX ? hue - HLSMAX : hue;
    if (at < HLSMAX / 6)
    {
        return low + Math.trunc(((high - low) * at + HLSMAX / 12) / (HLSMAX / 6));
    }
    if (at < HLSMAX / 2)
    {
        return high;
    }
    if (at < HLSMAX * 2 / 3)
    {
        return low + Math.trunc(((high - low) * (HLSMAX * 2 / 3 - at) + HLSMAX / 12)
            / (HLSMAX / 6));
    }
    return low;
};

/**
 * @param {ShlwapiHost} host
 * @returns {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any,
 *     returns?: string }>}
 *     Every export by name: the table is built from parts whose names are made
 *     from a stem and a spelling, which no narrower type can list.
 */
export function createShlwapiFunctions(host){
    const { guest } = host;
    /** @param {number} address */
    const pathAt = address=>
        (address >>> 0) === 0 ? null : guest.cstr(address, MAX_LENGTH);

    /** @param {number} address */
    const widePathAt = address=>((address >>> 0) === 0
        ? null : guest.wstr(address, MAX_LENGTH * 2));

    /** In the ANSI page a path is read in. @param {string} text */
    const narrow = text=>encodeAnsi(`${text}\0`);

    /**
     * PathCombine for either width. The destination may be one of the two
     * sources, so both are read before it is written; a failure leaves it
     * empty rather than as it was.
     *
     * @param {(address: number) => string | null} read
     * @param {(text: string) => Uint8Array} encode
     */
    const pathCombine = (read, encode)=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([destination, directory, file])=>{
            if ((destination >>> 0) === 0)
            {
                return 0;
            }
            const result = combine(read(directory), read(file));
            guest.setBytes(destination, encode(result ?? ''));
            return result === null ? 0 : wholeAddress(destination);
        },
    });

    /**
     * PathFindExtension for either width: the last dot of the last
     * component, or the terminator when there is none -- a dot in a
     * directory's name is not an extension of the file inside it. `unit` is
     * the bytes a character takes, which is how far the answer moves.
     *
     * @param {(address: number) => string | null} read @param {number} unit
     */
    const pathFindExtension = (read, unit)=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([pointer])=>{
            const path = read(pointer);
            return path === null ? 0 : wholeAddress(pointer) + extensionIndex(path) * unit;
        },
    });

    /**
     * PathCompactPath for either width.
     *
     * @param {(address: number) => string | null} read
     * @param {(text: string) => Uint8Array} encode
     */
    const pathCompactPath = (read, encode)=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([hdc, pointer, limit])=>{
            const path = read(pointer);
            if (path === null)
            {
                return 0;
            }
            const measure = host.textWidth;
            if (!measure)
            {
                host.divergence?.('PathCompactPath', 'no text measure: the path is left whole');
                return 1;
            }
            const text = compactPath(path, limit >>> 0, part=>measure(hdc >>> 0, part));
            if (text !== path)
            {
                guest.setBytes(pointer, encode(text));
            }
            return 1;
        },
    });

    /**
     * PathFindFileName for either width: what follows the last separator that
     * has something after it, so a path ending in a separator names its last
     * directory, slash and all.
     *
     * @param {(address: number) => string | null} read @param {number} unit
     */
    const pathFindFileName = (read, unit)=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([pointer])=>{
            const path = read(pointer);
            if (path === null)
            {
                return 0;
            }
            return wholeAddress(pointer) + fileNameStart(path) * unit;
        },
    });

    /**
     * PathStripPath for either width: the name PathFindFileName finds moved
     * to the start of the buffer, over the directories before it.
     *
     * @param {(address: number) => string | null} read
     * @param {(text: string) => Uint8Array} encode
     */
    const pathStripPath = (read, encode)=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([pointer])=>{
            const path = read(pointer);
            const start = path === null ? 0 : fileNameStart(path);
            if (path !== null && start > 0)
            {
                guest.setBytes(pointer, encode(path.slice(start)));
            }
            return 0;
        },
    });

    /**
     * PathAppend for either width: PathCombine of the path with the part, in
     * place, the part's leading backslashes dropped first unless it is a UNC
     * name -- so a part that starts at a root still goes under the path.
     *
     * @param {(address: number) => string | null} read
     * @param {(text: string) => Uint8Array} encode
     */
    const pathAppend = (read, encode)=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([pointer, more])=>{
            const path = read(pointer);
            const part = read(more);
            if (path === null || part === null)
            {
                return 0;
            }
            const result = combine(path, part.startsWith('\\\\') ? part : part.replace(/^\\+/, ''));
            if (result === null)
            {
                return 0;
            }
            guest.setBytes(pointer, encode(result));
            return 1;
        },
    });

    /** @param {(address: number) => string | null} read */
    const pathMatchSpec = read=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([file, spec])=>{
            const path = read(file);
            const masks = read(spec);
            return path !== null && masks !== null && matchesSpec(path, masks) ? 1 : 0;
        },
    });

    /**
     * PathMatchSpecEx for either width.
     *
     * @param {(address: number) => string | null} read
     */
    const pathMatchSpecEx = read=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([file, spec, flags])=>{
            const path = read(file);
            const masks = read(spec);
            if (path === null || masks === null)
            {
                return E_INVALIDARG;
            }
            const items = (flags & PMSF_MULTIPLE) !== 0 ? masks.split(';') : [masks];
            const strip = (flags & PMSF_DONT_STRIP_SPACES) === 0;
            return items.some(item=>{
                const mask = strip ? item.replace(/^ +/, '') : item;
                return mask === '*.*' || wildcard(path, mask);
            }) ? S_OK : S_FALSE;
        },
    });

    /**
     * PathIsDirectory for either width: the directory attribute of what the
     * path names, which is what Windows answers with, or 0 for a file or for
     * nothing there.
     *
     * @param {(address: number) => string | null} read
     */
    const pathIsDirectory = read=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([pointer])=>{
            const entry = statPath(host, read(pointer));
            return entry?.exists && entry.isDirectory ? FILE_ATTRIBUTE_DIRECTORY : 0;
        },
    });

    /**
     * PathIsDirectoryEmpty for either width: TRUE for a directory with nothing
     * in it; FALSE for one with anything, for a file and for nothing there. A
     * setup asks it of the folder it unpacked into before it takes the folder
     * away.
     *
     * @param {(address: number) => string | null} read
     */
    const pathIsDirectoryEmpty = read=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([pointer])=>{
            const path = read(pointer);
            const entry = statPath(host, path);
            if (!entry?.exists || !entry.isDirectory || !host.files?.list || !host.fullPath)
            {
                return 0;
            }
            return host.files.list(host.fullPath(/** @type {string} */ (path))).length === 0
                ? 1 : 0;
        },
    });

    /** A WORD answered through an out-parameter the caller may leave NULL. @param {number} address @param {number} value */
    const answerOutWord = (address, value)=>{
        if ((address >>> 0) !== 0)
        {
            guest.set16(address, value);
        }
    };

    /**
     * Calls advapi32's own function of that name with the program's
     * arguments as they came, so either width reads its strings itself.
     *
     * @param {string} name @param {number[]} args @returns {number}
     */
    const registry = (name, args)=>
        /** @type {number} */ (host.advapi32?.()[name].handler(args)) >>> 0;

    /**
     * SHDeleteEmptyKey for either width: the key opened, its subkeys and
     * values counted, and deleted only when it has neither.
     *
     * @param {'A' | 'W'} width
     */
    const deleteEmptyKey = width=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([key, subKey])=>{
            if (!host.advapi32 || !host.allocate)
            {
                return ERROR_CALL_NOT_IMPLEMENTED;
            }
            const out = host.allocate(12);
            if (!out)
            {
                return ERROR_NOT_ENOUGH_MEMORY;
            }
            try
            {
                const opened = registry(`RegOpenKeyEx${width}`, [key, subKey, 0, KEY_READ, out]);
                if (opened !== ERROR_SUCCESS)
                {
                    return opened;
                }
                const handle = guest.u32(out);
                const queried = registry(`RegQueryInfoKey${width}`,
                    [handle, 0, 0, 0, out + 4, 0, 0, out + 8, 0, 0, 0, 0]);
                registry('RegCloseKey', [handle]);
                if (queried !== ERROR_SUCCESS)
                {
                    return queried;
                }
                if (guest.u32(out + 4) !== 0 || guest.u32(out + 4 + 4) !== 0)
                {
                    return ERROR_KEY_HAS_CHILDREN;
                }
                return registry(`RegDeleteKey${width}`, [key, subKey]);
            }
            finally
            {
                host.free?.(out);
            }
        },
    });

    /**
     * A registry helper that is one advapi32 call under another name.
     *
     * @param {string} name @param {number} argBytes
     */
    const through = (name, argBytes)=>({
        argBytes,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ args)=>(host.advapi32
            ? registry(name, args) : ERROR_CALL_NOT_IMPLEMENTED),
    });

    /**
     * StrToIntEx and StrToInt64Ex for either width: TRUE and the number, or
     * FALSE with the out pointer left alone when no number starts the string.
     *
     * @param {(address: number) => string | null} read @param {number} bytes  the answer's
     */
    const strToIntEx = (read, bytes)=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([pointer, flags, out])=>{
            const text = read(pointer);
            const value = text === null || (out >>> 0) === 0
                ? null : leadingInteger(text, flags >>> 0);
            if (value === null)
            {
                return 0;
            }
            const answer = new DataView(new ArrayBuffer(8));
            answer.setBigInt64(0, value, true);
            guest.setBytes(out, new Uint8Array(answer.buffer, 0, bytes));
            return 1;
        },
    });

    /**
     * StrToInt for either width: a string that does not start with a digit or a
     * minus sign is 0 -- a plus sign or a leading space included -- and any
     * other is read as StrToIntEx reads it, to 32 bits.
     *
     * @param {(address: number) => string | null} read
     */
    const strToInt = read=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([pointer])=>{
            const text = read(pointer);
            if (text === null || !/^[-0-9]/.test(text))
            {
                return 0;
            }
            return Number(BigInt.asIntN(32, leadingInteger(text, 0) ?? 0n));
        },
    });

    /**
     * The copies between the two widths and within one (SHAnsiToUnicode,
     * SHUnicodeToAnsi, SHAnsiToAnsi, SHUnicodeToUnicode): as much of the
     * source as fits with its terminator, no character cut in two, and the
     * characters written - the terminator counted - as the answer; nothing
     * written and 0 for no room at all. A NULL source is the empty string.
     *
     * @param {(address: number) => string | null} read
     * @param {(text: string) => Uint8Array} encode  one character, unterminated
     * @param {number} unit  the bytes a character of the destination takes
     */
    const copyText = (read, encode, unit)=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([source, destination, room])=>{
            const limit = room | 0;
            if (limit <= 0 || (destination >>> 0) === 0)
            {
                return 0;
            }
            const text = read(source) ?? '';
            /** @type {number[]} */
            const bytes = [];
            let written = 0;
            for (const char of text)
            {
                const piece = encode(char);
                if (bytes.length + piece.length + unit > limit * unit)
                {
                    break;
                }
                bytes.push(...piece);
                written += piece.length / unit;
            }
            bytes.push(...new Array(unit).fill(0));
            guest.setBytes(destination, Uint8Array.from(bytes));
            return written + 1;
        },
    });
    /**
     * SHRegGetPath for either width.
     *
     * @param {'A' | 'W'} width
     */
    const registryPath = width=>({
        argBytes: 20,
        /** @param {number[]} args */
        handler: async([key, subKey, value, path])=>{
            if (!host.advapi32 || !host.allocate)
            {
                return ERROR_CALL_NOT_IMPLEMENTED;
            }
            const size = host.allocate(4);
            try
            {
                const bytes = MAX_PATH * (width === 'W' ? 2 : 1);
                guest.setBytes(size, Uint8Array.of(bytes & 0xff, bytes >>> 8, 0, 0));
                return /** @type {number} */ (await host.advapi32()[`RegGetValue${width}`]
                    .handler([key, subKey, value, RRF_RT_REG_SZ, 0, path, size])) >>> 0;
            }
            finally
            {
                host.free?.(size);
            }
        },
    });
    /** @param {string} char */
    const ansiChar = char=>encodeAnsi(char);
    /** @param {string} char */
    const wideChar = char=>utf16z(char).subarray(0, char.length * 2);

    const widths = createWidths(host);
    const unattached = createRefusals(host)('SHAutoComplete', { argBytes: 8, answer: S_OK,
        why: 'no autocompletion: the edit control is left as it is' });
    const unregisteredTemplate = createRefusals(host)('SHRegisterValidateTemplate', {
        argBytes: 8, answer: S_OK,
        why: 'no folder web view template is registered: there are no folder views' });

    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any,
        returns?: string }>} */
    const table = {
        ...(host.arrived ? createForwards(host.arrived, host.divergence) : {}),
        ...createPathFunctions(host, widths),
        ...createStringFunctions(host, widths),
        ...createUrlFunctions(host, widths),
        ...createRegistryHelpers(host),
        ...createUsKeyFunctions(host),
        ...createCharacterFunctions(host, widths),
        ...createUiFunctions(host, widths),
        ...createOrdinalFunctions(host),
        ...createStreams(host),
        ...createDataBlockFunctions(host),

        /**
         * Attaches the shell's autocompletion to an edit control. There is
         * no autocompletion object here to attach, and the edit control works
         * as it did: the call is answered S_OK, as an attachment that never
         * proposes anything, which is what the program sees on a real system
         * when the sources hold nothing to propose. A program checks the
         * HRESULT only to decide whether to go on without autocompletion,
         * which is what it does either way. No window is E_INVALIDARG.
         */
        SHAutoComplete: {
            sig: 'HRESULT SHAutoComplete(HWND hwndEdit, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([window])=>((window >>> 0) === 0 ? E_INVALIDARG : unattached.handler()),
        },

        StrToIntA: signed('int StrToIntA(LPCSTR pszSrc)', strToInt(pathAt)),
        StrToIntW: signed('int StrToIntW(LPCWSTR pszSrc)', strToInt(widePathAt)),

        StrToIntExA: signed(
            'BOOL StrToIntExA(LPCSTR pszString, DWORD dwFlags, int *piRet)',
            strToIntEx(pathAt, 4)),
        StrToIntExW: signed('BOOL StrToIntExW(LPCWSTR, DWORD, int *)', strToIntEx(widePathAt, 4)),

        StrToInt64ExA: signed(
            'BOOL StrToInt64ExA(LPCSTR pszString, DWORD dwFlags, '
                + 'LONGLONG *pllRet)',
            strToIntEx(pathAt, 8)),
        StrToInt64ExW: signed(
            'BOOL StrToInt64ExW(LPCWSTR, DWORD, LONGLONG *)',
            strToIntEx(widePathAt, 8)),

        SHAnsiToUnicode: signed(
            'int SHAnsiToUnicode(LPCSTR pszSrc, LPWSTR pwszDst, '
                + 'int cwchBuf)',
            copyText(pathAt, wideChar, 2)),
        SHUnicodeToAnsi: signed(
            'int SHUnicodeToAnsi(LPCWSTR pwszSrc, LPSTR pszDst, '
                + 'int cchBuf)',
            copyText(widePathAt, ansiChar, 1)),
        SHAnsiToAnsi: signed(
            'int SHAnsiToAnsi(LPCSTR pszSrc, LPSTR pszDst, int cchBuf)',
            copyText(pathAt, ansiChar, 1)),
        SHUnicodeToUnicode: signed(
            'int SHUnicodeToUnicode(LPCWSTR pwzSrc, LPWSTR pwzDst, '
                + 'int cwchBuf)',
            copyText(widePathAt, wideChar, 2)),

        /** RegGetValue's work: the SRRF flags are its RRF ones, bit for bit. */
        SHRegGetValueA: signed(
            'LSTATUS SHRegGetValueA(HKEY hkey, LPCSTR pszSubKey, LPCSTR pszValue, '
                + 'SRRFLAGS srrfFlags, DWORD *pdwType, void *pvData, DWORD *pcbData)',
            through('RegGetValueA', 28)),
        SHRegGetValueW: signed(
            'LSTATUS SHRegGetValueW(HKEY, LPCWSTR, LPCWSTR, SRRFLAGS, '
                + 'DWORD *, void *, DWORD *)',
            through('RegGetValueW', 28)),

        /**
         * A path the registry keeps, into a buffer of MAX_PATH characters: a
         * string value, its environment variables expanded where it is
         * REG_EXPAND_SZ - RegGetValue's answer for RRF_RT_REG_SZ. The flags
         * are reserved.
         */
        SHRegGetPathA: signed(
            'LSTATUS SHRegGetPathA(HKEY hKey, LPCSTR pcszSubKey, '
                + 'LPCSTR pcszValue, LPSTR pszPath, DWORD dwFlags)',
            registryPath('A')),
        SHRegGetPathW: signed(
            'LSTATUS SHRegGetPathW(HKEY, LPCWSTR, LPCWSTR, LPWSTR, DWORD)',
            registryPath('W')),

        /**
         * The subkey's values and every key beneath it into the destination:
         * RegCopyTree's work, the reserved word not passed on.
         */
        SHCopyKeyA: { sig: 'LSTATUS SHCopyKeyA(HKEY hkeySrc, LPCSTR pszSrcSubKey, HKEY hkeyDest, '
                          + 'DWORD fReserved)',
        handler: (/** @type {number[]} */ args)=>
            through('RegCopyTreeA', 12).handler(args.slice(0, 3)) },
        SHCopyKeyW: { sig: 'LSTATUS SHCopyKeyW(HKEY, LPCWSTR, HKEY, DWORD)',
            handler: (/** @type {number[]} */ args)=>
                through('RegCopyTreeW', 12).handler(args.slice(0, 3)) },

        /**
         * A second handle on the same key, which the caller closes on its
         * own: RegOpenKeyEx of no subkey; NULL when it cannot be had.
         */
        SHRegDuplicateHKey: {
            sig: 'HKEY SHRegDuplicateHKey(HKEY hKey)',
            /** @param {number[]} args */
            handler: async([key])=>{
                if (!host.advapi32 || !host.allocate)
                {
                    return 0;
                }
                const out = host.allocate(4);
                try
                {
                    const status = /** @type {number} */ (await host.advapi32().RegOpenKeyExW
                        .handler([key, 0, 0, MAXIMUM_ALLOWED, out])) >>> 0;
                    return status === ERROR_SUCCESS
                        ? guest.u32(out)
                        : 0;
                }
                finally
                {
                    host.free?.(out);
                }
            },
        },

        DllGetVersion: {
            sig: 'HRESULT DllGetVersion(DLLVERSIONINFO *pdvi)',
            /** @param {number[]} args */
            handler: ([info])=>answerDllVersion(guest, wholeAddress(info), SHLWAPI_VERSION),
        },

        /**
         * The subkey, its values and every key beneath it: RegDeleteTree's
         * work, where RegDeleteKey refuses a key with subkeys.
         */
        SHDeleteKeyA: signed(
            'DWORD SHDeleteKeyA(HKEY hkey, LPCSTR pszSubKey)',
            through('RegDeleteTreeA', 8)),
        SHDeleteKeyW: signed(
            'DWORD SHDeleteKeyW(HKEY hkey, LPCWSTR pszSubKey)',
            through('RegDeleteTreeW', 8)),

        /**
         * A key with a subkey or a value is not empty, and is kept:
         * ERROR_KEY_HAS_CHILDREN.
         */
        SHDeleteEmptyKeyA: signed(
            'DWORD SHDeleteEmptyKeyA(HKEY hkey, LPCSTR pszSubKey)',
            deleteEmptyKey('A')),
        SHDeleteEmptyKeyW: signed(
            'DWORD SHDeleteEmptyKeyW(HKEY hkey, LPCWSTR pszSubKey)',
            deleteEmptyKey('W')),

        SHDeleteValueA: signed(
            'DWORD SHDeleteValueA(HKEY hkey, LPCSTR pszSubKey, '
                + 'LPCSTR pszValue)',
            through('RegDeleteKeyValueA', 12)),
        SHDeleteValueW: signed(
            'DWORD SHDeleteValueW(HKEY hkey, LPCWSTR pszSubKey, '
                + 'LPCWSTR pszValue)',
            through('RegDeleteKeyValueW', 12)),

        PathFindExtensionA: {
            sig: 'LPSTR PathFindExtensionA(LPCSTR pszPath)',
            ...pathFindExtension(pathAt, 1),
        },

        PathFindExtensionW: {
            sig: 'LPWSTR PathFindExtensionW(LPCWSTR pszPath)',
            ...pathFindExtension(widePathAt, 2),
        },

        /**
         * The path made to fit dx pixels in the context's font -- the screen's
         * for no context -- in its own buffer, which it only ever shortens.
         */
        PathCompactPathA: signed(
            'BOOL PathCompactPathA(HDC hDC, LPSTR pszPath, UINT dx)',
            pathCompactPath(pathAt, narrow)),

        PathCompactPathW: signed(
            'BOOL PathCompactPathW(HDC hDC, LPWSTR pszPath, UINT dx)',
            pathCompactPath(widePathAt, utf16z)),

        PathFindFileNameA: {
            sig: 'LPSTR PathFindFileNameA(LPCSTR pszPath)',
            ...pathFindFileName(pathAt, 1),
        },

        PathFindFileNameW: {
            sig: 'LPWSTR PathFindFileNameW(LPCWSTR pszPath)',
            ...pathFindFileName(widePathAt, 2),
        },

        PathIsDirectoryA: signed('BOOL PathIsDirectoryA(LPCSTR pszPath)', pathIsDirectory(pathAt)),
        PathIsDirectoryW: signed(
            'BOOL PathIsDirectoryW(LPCWSTR pszPath)',
            pathIsDirectory(widePathAt)),

        PathIsDirectoryEmptyA: signed(
            'BOOL PathIsDirectoryEmptyA(LPCSTR pszPath)',
            pathIsDirectoryEmpty(pathAt)),
        PathIsDirectoryEmptyW: signed(
            'BOOL PathIsDirectoryEmptyW(LPCWSTR pszPath)',
            pathIsDirectoryEmpty(widePathAt)),

        PathCombineA: {
            sig: 'LPSTR PathCombineA(LPSTR pszDest, LPCSTR pszDir, LPCSTR pszFile)',
            ...pathCombine(pathAt, narrow),
        },
        PathCombineW: signed(
            'LPWSTR PathCombineW(LPWSTR, LPCWSTR, LPCWSTR)',
            pathCombine(widePathAt, utf16z)),

        PathAppendA: signed(
            'BOOL PathAppendA(LPSTR pszPath, LPCSTR pszMore)',
            pathAppend(pathAt, narrow)),
        PathAppendW: signed('BOOL PathAppendW(LPWSTR, LPCWSTR)', pathAppend(widePathAt, utf16z)),

        PathStripPathA: signed('void PathStripPathA(LPSTR pszPath)', pathStripPath(pathAt, narrow)),
        PathStripPathW: signed(
            'void PathStripPathW(LPWSTR pszPath)',
            pathStripPath(widePathAt, utf16z)),

        PathMatchSpecA: signed(
            'BOOL PathMatchSpecA(LPCSTR pszFile, LPCSTR pszSpec)',
            pathMatchSpec(pathAt)),
        PathMatchSpecW: signed('BOOL PathMatchSpecW(LPCWSTR, LPCWSTR)', pathMatchSpec(widePathAt)),

        /**
         * S_OK for a match and S_FALSE for none. PMSF_NORMAL takes the spec
         * as one mask; PMSF_MULTIPLE as a `;` list, each mask's leading
         * spaces skipped unless PMSF_DONT_STRIP_SPACES says not to.
         */
        PathMatchSpecExA: signed(
            'HRESULT PathMatchSpecExA(LPCSTR pszFile, LPCSTR pszSpec, '
                + 'DWORD dwFlags)',
            pathMatchSpecEx(pathAt)),
        PathMatchSpecExW: signed(
            'HRESULT PathMatchSpecExW(LPCSTR pszFile, LPCSTR pszSpec, '
                + 'DWORD dwFlags)',
            pathMatchSpecEx(widePathAt)),

        /**
         * Integer arithmetic rounded at each step, so a colour taken apart and
         * put back together with ColorHLSToRGB lands within a step or two of
         * each channel it started from.
         */
        ColorRGBToHLS: {
            sig: 'void ColorRGBToHLS(COLORREF clrRGB, WORD *pwHue, WORD *pwLuminance, '
                + 'WORD *pwSaturation)',
            /** @param {number[]} args */
            handler: ([rgb, hueOut, luminanceOut, saturationOut])=>{
                const red = rgb & 0xff;
                const green = rgb >>> 8 & 0xff;
                const blue = rgb >>> 16 & 0xff;
                const most = Math.max(red, green, blue);
                const least = Math.min(red, green, blue);
                const sum = most + least;
                const span = most - least;
                const luminance = Math.trunc((sum * HLSMAX + RGBMAX) / (2 * RGBMAX));
                let hue = HUE_UNDEFINED;
                let saturation = 0;
                if (span !== 0)
                {
                    saturation = luminance <= HLSMAX / 2
                        ? Math.trunc((span * HLSMAX + Math.trunc(sum / 2)) / sum)
                        : Math.trunc((span * HLSMAX + Math.trunc((2 * RGBMAX - sum) / 2))
                            / (2 * RGBMAX - sum));
                    /** @param {number} channel */
                    const delta = channel=>Math.trunc(((most - channel) * (HLSMAX / 6)
                        + Math.trunc(span / 2)) / span);
                    hue = red === most ? delta(blue) - delta(green)
                        : green === most ? HLSMAX / 3 + delta(red) - delta(blue)
                            : HLSMAX * 2 / 3 + delta(green) - delta(red);
                    hue = hue < 0 ? hue + HLSMAX : hue > HLSMAX ? hue - HLSMAX : hue;
                }
                answerOutWord(hueOut, hue);
                answerOutWord(luminanceOut, luminance);
                answerOutWord(saturationOut, saturation);
                return 0;
            },
        },

        ColorHLSToRGB: {
            sig: 'COLORREF ColorHLSToRGB(WORD wHue, WORD wLuminance, WORD wSaturation)',
            /** @param {number[]} args */
            handler: ([hueArgument, luminanceArgument, saturationArgument])=>{
                const hue = hueArgument & 0xffff;
                const luminance = luminanceArgument & 0xffff;
                const saturation = saturationArgument & 0xffff;
                if (saturation === 0)
                {
                    const grey = Math.min(RGBMAX, Math.trunc(luminance * RGBMAX / HLSMAX));
                    return (grey | grey << 8 | grey << 16) >>> 0;
                }
                const high = luminance <= HLSMAX / 2
                    ? Math.trunc((luminance * (HLSMAX + saturation) + HLSMAX / 2) / HLSMAX)
                    : luminance + saturation
                        - Math.trunc((luminance * saturation + HLSMAX / 2) / HLSMAX);
                const low = 2 * luminance - high;
                /** @param {number} at */
                const channel = at=>Math.max(0, Math.min(RGBMAX,
                    Math.trunc((hueToChannel(low, high, at) * RGBMAX + HLSMAX / 2) / HLSMAX)));
                return (channel(hue + HLSMAX / 3) | channel(hue) << 8
                    | channel(hue - HLSMAX / 3) << 16) >>> 0;
            },
        },
    };

    /**
     * One of user32's or gdi32's own calls, or null without the library.
     *
     * @param {string} library @param {string} name @param {number[]} args
     */
    const call = (library, name, args)=>{
        const entry = host.library?.(library)?.[name];
        return entry ? /** @type {number} */ (entry.handler(args)) : null;
    };

    /**
     * SHRegSetPath for either width: the path written as REG_EXPAND_SZ with
     * the start PathUnExpandEnvStrings puts a variable back for, or as it is.
     *
     * @param {import('./text.js').Width} width
     */
    const registrySetPath = width=>({
        argBytes: 20,
        /** @param {number[]} args */
        handler: ([key, subKey, value, path])=>{
            const suffix = width.wide ? 'W' : 'A';
            const text = width.read(path);
            const scratch = host.allocate?.(MAX_PATH * width.unit) ?? 0;
            if (text === null || !scratch)
            {
                return ERROR_CALL_NOT_IMPLEMENTED;
            }
            try
            {
                const unexpanded = table[`PathUnExpandEnvStrings${suffix}`].handler([path, scratch,
                    MAX_PATH]) ? width.read(scratch) ?? text : text;
                guest.setBytes(scratch, width.sz(unexpanded));
                return table[`SHSetValue${suffix}`].handler([key, subKey, value, REG_EXPAND_SZ,
                    scratch, (unexpanded.length + 1) * width.unit]);
            }
            finally
            {
                host.free?.(scratch);
            }
        },
    });

    return {
        ...table,

        SHRegSetPathA: signed(
            'LSTATUS SHRegSetPathA(HKEY hKey, LPCSTR pcszSubKey, '
                + 'LPCSTR pcszValue, LPCSTR pcszPath, DWORD dwFlags)',
            registrySetPath(widths.A)),
        SHRegSetPathW: signed(
            'LSTATUS SHRegSetPathW(HKEY hKey, LPCSTR pcszSubKey, '
                + 'LPCSTR pcszValue, LPCSTR pcszPath, DWORD dwFlags)',
            registrySetPath(widths.W)),

        /**
         * The luminance moved by n tenths of a percent: of the luminance the
         * colour has with fScale, of the whole range without, held in range;
         * hue and saturation kept.
         */
        ColorAdjustLuma: {
            sig: 'COLORREF ColorAdjustLuma(COLORREF clrRGB, int n, BOOL fScale)',
            /** @param {number[]} args */
            handler: ([rgb, amount, scale])=>{
                const scratch = (amount | 0) === 0 ? 0 : host.allocate?.(8) ?? 0;
                if (!scratch)
                {
                    return wholeAddress(rgb);
                }
                try
                {
                    table.ColorRGBToHLS.handler([rgb, scratch, scratch + 2, scratch + 4]);
                    const hue = guest.u16(scratch);
                    const luminance = guest.u16(scratch + 2);
                    const saturation = guest.u16(scratch + 4);
                    const base = (scale | 0) !== 0 ? luminance : HLSMAX;
                    const moved = Math.max(0, Math.min(HLSMAX,
                        luminance + Math.trunc(base * (amount | 0) / 1000)));
                    return table.ColorHLSToRGB.handler([hue, moved, saturation]);
                }
                finally
                {
                    host.free?.(scratch);
                }
            },
        },

        /** The halftone palette of the context, gdi32's own. */
        SHCreateShellPalette: {
            sig: 'HPALETTE SHCreateShellPalette(HDC hdc)',
            /** @param {number[]} args */
            handler: ([hdc])=>call('GDI32.dll', 'CreateHalftonePalette', [hdc]) ?? 0,
        },

        /**
         * Internet Explorer's Enhanced Security Configuration is a server's
         * alone: off.
         */
        IsInternetESCEnabled: { sig: 'BOOL IsInternetESCEnabled(void)', handler: ()=>0 },

        /**
         * Whether the machine has too little memory for Internet Explorer 4's
         * features, the only question it is asked: never, here.
         */
        SHIsLowMemoryMachine: { sig: 'BOOL SHIsLowMemoryMachine(DWORD dwType)', handler: ()=>0 },

        /**
         * Registers a web view template as trusted for Explorer's folder views,
         * which this machine does not show: S_OK, and said once.
         */
        SHRegisterValidateTemplate: signed(
            'HRESULT SHRegisterValidateTemplate(LPCWSTR filename, '
                + 'BOOL unknown)',
            unregisteredTemplate),

        /** kernel32's own. */
        DelayLoadFailureHook: {
            sig: 'FARPROC DelayLoadFailureHook(LPCSTR pszDllName, LPCSTR pszProcName)',
            /** @param {number[]} args */
            handler: args=>call('KERNEL32.dll', 'DelayLoadFailureHook', args) ?? 0,
        },
    };
}
