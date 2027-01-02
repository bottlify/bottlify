/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A registration file (.reg): what regedit imports and `reg import` reads,
 * which setups write and run as `regedit /s settings.reg`.
 *
 * The file opens with its version line - `REGEDIT4`, whose strings are in the
 * ANSI code page, or `Windows Registry Editor Version 5.00`, written as UTF-16,
 * whose strings are UTF-16 - and then holds keys and values:
 *
 *   [HKEY_CURRENT_USER\Software\Vendor]     the key, made where it is not
 *   [-HKEY_CURRENT_USER\Software\Old]       the key and all below it removed
 *   "Name"="text"                           a string; \\ and \" inside it
 *                                           (the key's default value is named `@`)
 *   "Count"=dword:0000002a                  a DWORD, eight hex digits
 *   "Data"=hex:01,02,ff                     binary, a byte a pair
 *   "Path"=hex(2):25,00,...                 any type by number, as bytes
 *   "Gone"=-                                the value removed
 *
 * Hex data goes on on the next line where a comma and a backslash end this one,
 * past blank lines and `;` comments. A `;` comment may also follow a value; what
 * no value is written as is skipped to its line's end, and so are a value before
 * any key and a key under no root of the registry's.
 *
 * `REGEDIT` alone opens the Windows 3.1 form: `HKEY_CLASSES_ROOT\key = text`, a key's
 * default value a line.
 */

import { decodeAnsi } from '../kernel32/locale.js';
import { utf16, utf16z } from '../common/utf16.js';

/** The registry's roots, by the short name and the long one, as reg and regedit read them. */
export const ROOTS = Object.freeze({
    HKLM: 0x80000002, HKEY_LOCAL_MACHINE: 0x80000002,
    HKCU: 0x80000001, HKEY_CURRENT_USER: 0x80000001,
    HKCR: 0x80000000, HKEY_CLASSES_ROOT: 0x80000000,
    HKU: 0x80000003, HKEY_USERS: 0x80000003,
    HKCC: 0x80000005, HKEY_CURRENT_CONFIG: 0x80000005,
});

const REG_NONE = 0;
const REG_SZ = 1;
const REG_EXPAND_SZ = 2;
const REG_BINARY = 3;
const REG_DWORD = 4;
const REG_MULTI_SZ = 7;

/** The first line of each kind of file; any other opening with VERSION_3 is read as that. */
const VERSION_3 = 'REGEDIT';
const VERSION_4 = 'REGEDIT4';
const VERSION_5 = 'Windows Registry Editor Version 5.00';

/**
 * @typedef {{ kind: 'key', root: number, path: string, remove: boolean }
 *     | { kind: 'value', name: string, type: number, data: Uint8Array | null }} RegEntry
 *     A key, or a value of the key before it; `data` null removes the value.
 */

/**
 * A quoted string's text and where it ends, its escapes undone; null for one
 * that does not close or holds `\0`, a null no string has.
 *
 * @param {string} line @param {number} at  Just past the opening quote.
 * @returns {{ text: string, end: number } | null}
 */
function quoted(line, at){
    let text = '';
    for (let index = at; index < line.length; index++)
    {
        const char = line[index];
        if (char === '\\' && line[index + 1] === '0')
        {
            return null;
        }
        if (char === '\\' && index + 1 < line.length)
        {
            text += line[++index];
        }
        else if (char === '"')
        {
            return { text, end: index + 1 };
        }
        else
        {
            text += char;
        }
    }
    return null;
}

/** What may stand after a value: nothing, or a comment. */
const REST = /^\s*(?:;.*)?$/;
/** Hex data on one line: bytes with a comma after each, the last without one, the rest. */
const HEX_LINE = /^\s*((?:[0-9a-f]{1,2}\s*,\s*)*)([0-9a-f]{1,2})?\s*(.*)$/i;
/** The end of a line whose data go on. */
const CONTINUED = /^\\\s*(?:;.*)?$/;

/**
 * The bytes of hex data, read over as many lines as they go on for; null where
 * something else stands among them, its line taken with them, a key's too: so
 * Windows reads one (Wine's reg import tests, Wine54a and Wine55h).
 *
 * @param {string} text  The first line's, past the colon.
 * @param {() => string | undefined} nextLine
 * @returns {number[] | null}
 */
function hexData(text, nextLine){
    /** @type {number[]} */
    const bytes = [];
    for (let line = text, first = true; ; first = false)
    {
        const [, listed, last = '', rest] = /** @type {RegExpExecArray} */ (HEX_LINE.exec(line));
        const from = bytes.length;
        for (const [pair] of `${listed}${last}`.matchAll(/[0-9a-f]+/gi))
        {
            bytes.push(parseInt(pair, 16));
        }
        if (bytes.length === from && !first)
        {
            return null;
        }
        if (REST.test(rest))
        {
            return bytes;
        }
        if (last !== '' || !CONTINUED.test(rest))
        {
            return null;
        }
        let next = nextLine();
        while (next !== undefined && REST.test(next))
        {
            next = nextLine();
        }
        if (next === undefined)
        {
            return bytes;
        }
        line = next;
    }
}

/**
 * A value's type and bytes from what follows its `=`, or undefined for text
 * no value is written as. A string is stored in the registry's width (UTF-16);
 * hex(n) data are the bytes as written, an expandable or a multiple string's
 * terminated.
 *
 * @param {string} text @param {boolean} ansi  In a REGEDIT4 file.
 * @param {() => string | undefined} nextLine
 * @returns {{ type: number, data: Uint8Array | null } | undefined}
 */
function valueOf(text, ansi, nextLine){
    if (text.startsWith('-'))
    {
        return REST.test(text.slice(1)) ? { type: REG_NONE, data: null } : undefined;
    }
    if (text.startsWith('"'))
    {
        const string = quoted(text, 1);
        return string && REST.test(text.slice(string.end))
            ? { type: REG_SZ, data: utf16z(string.text) } : undefined;
    }
    const dword = /^dword:\s*([0-9a-f]{1,8})(.*)$/i.exec(text);
    if (dword)
    {
        const data = new Uint8Array(4);
        new DataView(data.buffer).setUint32(0, parseInt(dword[1], 16), true);
        return REST.test(dword[2]) ? { type: REG_DWORD, data } : undefined;
    }
    const hex = /^hex(?:\(([0-9a-f]{1,8})\))?:(.*)$/i.exec(text);
    const data = hex && hexData(hex[2], nextLine);
    if (!hex || !data)
    {
        return undefined;
    }
    const type = hex[1] === undefined ? REG_BINARY : parseInt(hex[1], 16);
    // A REGEDIT4 file spells a string type's bytes in the ANSI code page;
    // the registry keeps them as UTF-16, as regedit stores them.
    const narrow = ansi && (type === REG_SZ || type === REG_EXPAND_SZ || type === REG_MULTI_SZ);
    const terminator = narrow ? [0] : [0, 0];
    if ((type === REG_EXPAND_SZ || type === REG_MULTI_SZ) && data.length > 0
        && data.slice(-terminator.length).some(byte=>byte !== 0))
    {
        data.push(...terminator);
    }
    const bytes = Uint8Array.from(data);
    return { type, data: narrow ? utf16(decodeAnsi(bytes)) : bytes };
}

/**
 * A Windows 3.1 file's lines: a key of HKEY_CLASSES_ROOT up to the first blank,
 * and its default value past an equals sign and one space, or past the blanks.
 *
 * @param {string[]} lines @returns {RegEntry[]}
 */
const entriesOfOldFile = lines=>lines.flatMap(line=>{
    const read = /^HKEY_CLASSES_ROOT\\([^ \t]+)[ \t]*(?:= ?)?(.*)$/.exec(line);
    return read ? [{ kind: 'key', root: ROOTS.HKCR, path: read[1], remove: false },
        { kind: 'value', name: '', type: REG_SZ, data: utf16z(read[2]) }] : [];
});

/**
 * What a registration file holds, or why it is not one: its version line
 * first, then each key and value in the order written.
 *
 * @param {string} text  The file decoded: UTF-16 or the ANSI code page.
 * @returns {{ entries: RegEntry[] } | { error: string }}
 */
export function parseRegFile(text){
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    const first = lines[0].trim();
    if (first !== VERSION_4 && first !== VERSION_5)
    {
        return first.startsWith(VERSION_3) ? { entries: entriesOfOldFile(lines.slice(1)) }
            : { error: 'not a registration file' };
    }
    /** @type {RegEntry[]} */
    const entries = [];
    let inKey = false;
    let at = 1;
    const nextLine = ()=>lines[at++];
    for (let whole = nextLine(); whole !== undefined; whole = nextLine())
    {
        const line = whole.trim();
        if (line.startsWith('['))
        {
            const close = line.lastIndexOf(']');
            if (close < 0)
            {
                continue;
            }
            const body = line.slice(1, close);
            const remove = body.startsWith('-');
            const name = remove ? body.slice(1) : body;
            const cut = name.indexOf('\\');
            const root = /** @type {Record<string, number>} */ (ROOTS)[
                (cut < 0 ? name : name.slice(0, cut)).toUpperCase()];
            inKey = root !== undefined && !remove;
            if (root !== undefined)
            {
                entries.push({ kind: 'key', root, path: cut < 0 ? '' : name.slice(cut + 1)
                    .replace(/\\+$/, ''), remove });
            }
            continue;
        }
        if (!inKey)
        {
            continue;
        }
        let name;
        let rest;
        if (line.startsWith('@'))
        {
            name = '';
            rest = line.slice(1);
        }
        else if (line.startsWith('"'))
        {
            const named = quoted(line, 1);
            if (!named)
            {
                continue;
            }
            name = named.text;
            rest = line.slice(named.end);
        }
        else
        {
            continue;
        }
        rest = rest.trim();
        if (!rest.startsWith('='))
        {
            continue;
        }
        const value = valueOf(rest.slice(1).trim(), first === VERSION_4, nextLine);
        if (value)
        {
            entries.push({ kind: 'value', name, ...value });
        }
    }
    return { entries };
}

const KEY_ALL_ACCESS = 0xf003f;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;

/**
 * Writes a file's entries into the registry through advapi32, as the program
 * importing it calls it: each key made or removed, each value set or removed
 * in the key before it.
 *
 * @param {import('./msiexec.js').ProgramContext} context
 * @param {RegEntry[]} entries
 * @param {number} [view]  KEY_WOW64_32KEY or KEY_WOW64_64KEY, 0 for the program's own.
 * @returns {Promise<number>}  ERROR_SUCCESS, or the first error a call answered
 */
export async function importRegEntries(context, entries, view = 0){
    /** @param {string} name @param {number[]} args */
    const advapi = (name, args)=>context.call('ADVAPI32.dll', name, args);
    let key = 0;
    let first = ERROR_SUCCESS;
    /** @param {number} code */
    const note = code=>{
        if (code !== ERROR_SUCCESS && first === ERROR_SUCCESS)
        {
            first = code;
        }
    };
    const close = async()=>{
        if (key !== 0)
        {
            await advapi('RegCloseKey', [key]);
            key = 0;
        }
    };
    /** @param {number} root @param {string} path */
    const removeTree = async(root, path)=>{
        if (view === 0)
        {
            return await advapi('RegDeleteTreeW', [root, context.wide(path)]);
        }
        // RegDeleteTree looks in the caller's own view: what is under the key goes
        // through a handle in the other, and the key itself by RegDeleteKeyEx.
        const out = context.block(context.pointerSize);
        const opened = await advapi('RegOpenKeyExW', [root, context.wide(path), 0,
            KEY_ALL_ACCESS | view, out]);
        if (opened !== ERROR_SUCCESS)
        {
            return opened;
        }
        const held = new DataView(context.read(out, 4).buffer).getUint32(0, true);
        const emptied = await advapi('RegDeleteTreeW', [held, 0]);
        await advapi('RegCloseKey', [held]);
        return emptied !== ERROR_SUCCESS ? emptied
            : await advapi('RegDeleteKeyExW', [root, context.wide(path), view, 0]);
    };
    for (const entry of entries)
    {
        if (entry.kind === 'key')
        {
            await close();
            if (entry.remove)
            {
                const removed = await removeTree(entry.root, entry.path);
                // A key that was never there is already as the file asks.
                note(removed === ERROR_FILE_NOT_FOUND ? ERROR_SUCCESS : removed);
                continue;
            }
            const out = context.block(context.pointerSize);
            const code = await advapi('RegCreateKeyExW', [entry.root, context.wide(entry.path),
                0, 0, 0, KEY_ALL_ACCESS | view, 0, out, 0]);
            note(code);
            key = code === ERROR_SUCCESS
                ? new DataView(context.read(out, 4).buffer).getUint32(0, true) : 0;
            continue;
        }
        if (key === 0)
        {
            continue;
        }
        if (entry.data === null)
        {
            const removed = await advapi('RegDeleteValueW', [key, context.wide(entry.name)]);
            note(removed === ERROR_FILE_NOT_FOUND ? ERROR_SUCCESS : removed);
            continue;
        }
        note(await advapi('RegSetValueExW', [key, context.wide(entry.name), 0, entry.type,
            context.bytes(entry.data), entry.data.length]));
    }
    await close();
    return first;
}
