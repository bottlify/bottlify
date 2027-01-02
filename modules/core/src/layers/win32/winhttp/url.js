/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WinHttpCrackUrl: WinINet's split of a URL (`wininet/url.js`) by WinHTTP's own rules. It knows two
 * schemes, with numbers of its own, and a URL needs its `//`, a host and a port that is one.
 *
 * cold: once a request
 */

import { URL_COMPONENTS, crackUrl } from '../wininet/url.js';

const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_WINHTTP_INVALID_URL = 12005;
const ERROR_WINHTTP_UNRECOGNIZED_SCHEME = 12006;

/** WinHTTP's own scheme numbers. @type {Readonly<Record<string, number>>} */
export const SCHEMES = Object.freeze({ http: 1, https: 2 });

export const ICU_ESCAPE = 0x80000000;
const ICU_DECODE = 0x10000000;
/** What ICU_ESCAPE does not leave of a path as it is. */
const NOT_KEPT = /[^!$&'()*+,\-./0-9:;=?@A-Z_a-z]/g;
/** Characters a URL may run to, read terminated. */
const MAX_URL = 0x8000;
const MAX_PORT = 0xffff;

/** @param {string} char */
const escapeOf = char=>`%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
/** A path escaped, or null: a character past a byte has no escape. @param {string} text */
export const escaped = text=>(/[^\0-\xff]/.test(text) ? null : text.replace(NOT_KEPT, escapeOf));
/** @param {string} text */
const decoded = text=>text.replace(/%([0-9a-f]{2})/gi,
    (_, digits)=>String.fromCharCode(parseInt(digits, 16)));

/** A URL's pieces, or the error it is refused with. @param {string} text */
function piecesOf(text){
    const cracked = crackUrl(text);
    const scheme = cracked ? SCHEMES[cracked.scheme.text.toLowerCase()] : undefined;
    if (!cracked || scheme === undefined)
    {
        return ERROR_WINHTTP_UNRECOGNIZED_SCHEME;
    }
    const { host } = cracked;
    const port = text.slice(host.at + host.text.length + 1, cracked.path.at);
    return !text.startsWith('//', cracked.scheme.text.length + 1) || host.text === ''
        || !/^\d*$/.test(port) || Number(port) > MAX_PORT ? ERROR_WINHTTP_INVALID_URL
        : { ...cracked, schemeNumber: scheme };
}

/**
 * The error, 0 for none. A component is copied into the buffer it is given, or, asked for by a
 * length and no buffer, pointed into the URL; one of neither is left alone.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} url @param {number} length
 * @param {number} flags @param {number} components
 */
export function crackInto(guest, url, length, flags, components){
    const URL = URL_COMPONENTS.at(guest.pointerSize);
    if (!url || !components || guest.u32(components) !== URL.SIZE)
    {
        return ERROR_INVALID_PARAMETER;
    }
    const pieces = piecesOf(length === 0 ? guest.wstr(url, MAX_URL * 2)
        : guest.text(url, true, length * 2, true));
    if (typeof pieces === 'number')
    {
        return pieces;
    }
    const changed = (flags & (ICU_ESCAPE | ICU_DECODE)) !== 0;
    // A query nobody asked for is of the path.
    const whole = guest.ptr(components + URL.lpszExtraInfo) === 0
        && guest.u32(components + URL.dwExtraInfoLength) === 0;
    const asked = [];
    for (const [name, pointerAt, lengthAt] of /** @type {const} */ ([
        ['scheme', URL.lpszScheme, URL.dwSchemeLength],
        ['host', URL.lpszHostName, URL.dwHostNameLength],
        ['user', URL.lpszUserName, URL.dwUserNameLength],
        ['password', URL.lpszPassword, URL.dwPasswordLength],
        ['path', URL.lpszUrlPath, URL.dwUrlPathLength],
        ['extra', URL.lpszExtraInfo, URL.dwExtraInfoLength]]))
    {
        const buffer = guest.ptr(components + pointerAt);
        const room = guest.u32(components + lengthAt);
        const tail = name === 'path' || name === 'extra';
        /** @type {string | null} */
        let text = name === 'path' && whole ? pieces.path.text + pieces.extra.text
            : pieces[name].text;
        text = (flags & ICU_DECODE) !== 0 ? decoded(text) : text;
        text = (flags & ICU_ESCAPE) !== 0 && tail ? escaped(text) : text;
        // What is changed is nowhere in the URL to be pointed at.
        if (buffer !== 0 && room === 0 || buffer === 0 && room !== 0 && changed || text === null)
        {
            return ERROR_INVALID_PARAMETER;
        }
        if (room !== 0)
        {
            // A path or a query that is not there lies empty where it would be; a user is none.
            const at = text !== '' || tail ? url + pieces[name].at * 2 : 0;
            asked.push({ buffer, room, text, at, pointerAt, lengthAt });
        }
    }
    let short = false;
    for (const { buffer, room, text, at, pointerAt, lengthAt } of asked)
    {
        const fits = buffer === 0 || room > text.length;
        short ||= !fits;
        guest.set32(components + lengthAt, fits ? text.length : text.length + 1);
        if (buffer === 0)
        {
            guest.setPtr(components + pointerAt, at);
        }
        else if (fits)
        {
            guest.setText(buffer, text, true);
        }
    }
    if (short)
    {
        return ERROR_INSUFFICIENT_BUFFER;
    }
    guest.set32(components + URL.nScheme, pieces.schemeNumber);
    guest.set16(components + URL.nPort, pieces.port);
    return 0;
}
