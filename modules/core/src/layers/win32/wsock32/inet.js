/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Addresses as inet_pton reads them and inet_ntop writes them: IPv4 as four
 * decimal parts and nothing else (inet_addr's octal, hex and short forms are
 * not presentation format), IPv6 in RFC 4291's text forms -- a `::` once, a
 * dotted IPv4 tail -- written back in RFC 5952's canonical one.
 */

import { byteAt } from '../kernel32/byte-input.js';

import { numberOf, parseHost } from './sockaddr.js';

/** @typedef {import('../kernel32/byte-input.js').ByteInput} AddressBytes */

/** @param {AddressBytes} bytes @param {number} [at] */
export function formatIpv4Text(bytes, at = 0){
    return `${byteAt(bytes, at)}.${byteAt(bytes, at + 1)}.${byteAt(bytes, at + 2)}.`
        + byteAt(bytes, at + 3);
}

/** @param {AddressBytes} bytes @param {number} index */
const groupAt = (bytes, index)=>byteAt(bytes, index * 2) << 8 | byteAt(bytes, index * 2 + 1);

/**
 * The four bytes of a dotted-decimal address, or null.
 *
 * @param {string} text
 * @returns {Uint8Array | null}
 */
export function parseIpv4Text(text){
    const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
    if (!parts)
    {
        return null;
    }
    const bytes = parts.slice(1).map(Number);
    return bytes.every((byte, at)=>byte <= 255 && String(byte) === parts[at + 1])
        ? Uint8Array.from(bytes) : null;
}

/**
 * The sixteen bytes of an IPv6 address, or null.
 *
 * @param {string} text
 * @returns {Uint8Array | null}
 */
export function parseIpv6Text(text){
    if (text.split('::').length > 2)
    {
        return null;
    }
    /** @param {string} part @returns {number[] | null} the 16-bit groups */
    const groups = part=>{
        if (part === '')
        {
            return [];
        }
        const pieces = part.split(':');
        /** @type {number[]} */
        const out = [];
        for (const [index, piece] of pieces.entries())
        {
            if (index === pieces.length - 1 && piece.includes('.'))
            {
                const four = parseIpv4Text(piece);
                if (!four)
                {
                    return null;
                }
                out.push(four[0] << 8 | four[1], four[2] << 8 | four[3]);
            }
            else if (/^[0-9a-fA-F]{1,4}$/.test(piece))
            {
                out.push(parseInt(piece, 16));
            }
            else
            {
                return null;
            }
        }
        return out;
    };
    const [head, tail] = text.split('::');
    const front = groups(head);
    const back = tail === undefined ? [] : groups(tail);
    if (!front || !back)
    {
        return null;
    }
    // A dotted tail is only the address's last 32 bits, never in its front half.
    if (tail !== undefined && head.includes('.'))
    {
        return null;
    }
    const total = front.length + back.length;
    if (tail === undefined ? total !== 8 : total > 7)
    {
        return null;
    }
    const all = [...front, ...new Array(8 - total).fill(0), ...back];
    const bytes = new Uint8Array(16);
    all.forEach((group, index)=>{
        bytes[index * 2] = group >> 8;
        bytes[index * 2 + 1] = group & 0xff;
    });
    return bytes;
}

/**
 * An IPv6 address in RFC 5952's form: lower-case hex without leading zeros,
 * the longest run of two or more zero groups (the first of equal ones) as
 * `::`, and the last 32 bits dotted where they are an IPv4 address: mapped, compatible or ISATAP's.
 *
 * @param {AddressBytes} bytes
 */
export function formatIpv6Text(bytes){
    let best = -1;
    let bestLength = 1;
    let run = 0;
    for (let at = 0; at < 8; at++)
    {
        const group = groupAt(bytes, at);
        if (at === 5 && run === 5 && group === 0xffff)
        {
            return `::ffff:${formatIpv4Text(bytes, 12)}`;
        }
        run = group === 0 ? run + 1 : 0;
        if (run > bestLength)
        {
            best = at + 1 - run;
            bestLength = run;
        }
    }
    const dotted = best === 0 && bestLength === 6 && groupAt(bytes, 6) !== 0
        || groupAt(bytes, 5) === 0x5efe && (groupAt(bytes, 4) & ~0x200) === 0;
    let text = '';
    for (let at = 0; at < 8;)
    {
        if (at === 6 && dotted)
        {
            return `${text}${text.endsWith(':') ? '' : ':'}${formatIpv4Text(bytes, 12)}`;
        }
        if (at === best)
        {
            text += '::';
            at += bestLength;
            continue;
        }
        if (at && !text.endsWith(':'))
        {
            text += ':';
        }
        text += groupAt(bytes, at++).toString(16);
    }
    return text;
}

/** @param {string | undefined} text @returns {number} a port, NaN for what is none */
const portOf = text=>{
    const port = text === undefined ? 0 : numberOf(text);
    return text !== undefined && port === 0 || port > 0xffff ? NaN : port;
};

/**
 * An IPv4 address with its port, as WSAStringToAddress reads it: one to four numbers, the last of
 * them every byte the others left, and no character beside them.
 *
 * @param {string} text
 * @returns {{ host: number, port: number } | null}  The address in host order.
 */
export function parseIpv4Endpoint(text){
    const [address, service, ...rest] = text.split(':');
    const host = parseHost(address);
    const port = portOf(service);
    return rest.length > 0 || host === null || Number.isNaN(port) ? null : { host, port };
}

/**
 * An IPv6 address with its scope and its port, which needs the address in brackets.
 *
 * @param {string} text
 * @returns {{ bytes: Uint8Array, scope: number, port: number } | null}
 */
export function parseIpv6Endpoint(text){
    const found = /^\[([^\]%]+)(?:%(\d+))?\](?::(.*))?$/.exec(text)
        ?? /^([^[\]%]+)(?:%(\d+))?$/.exec(text);
    const bytes = found && parseIpv6Text(found[1]);
    const port = portOf(found?.[3]);
    return !bytes || Number.isNaN(port) ? null
        : { bytes, scope: Number(found?.[2] ?? 0) >>> 0, port };
}
