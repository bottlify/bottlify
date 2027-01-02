/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Addresses, and the byte order they are kept in.
 *
 * Every number that crosses this boundary is in network order, which on x86
 * means the bytes inside the field run the other way from every other field the
 * guest has. That is the whole difficulty: a port read without the swap is a
 * plausible port, an address read without it is a plausible address, and a
 * program built on either talks confidently to the wrong place. So the swap
 * lives in exactly two functions and nothing else is allowed to do it by hand.
 *
 * sockaddr_in is sixteen bytes and only the first eight carry anything:
 *
 *     +0  short  sin_family    AF_INET
 *     +2  ushort sin_port      network order
 *     +4  ulong  sin_addr      network order
 *     +8  char[8] sin_zero     zero, and callers do compare it
 */

import { AF_INET, INADDR_NONE } from './constants.js';

export const SOCKADDR_IN_SIZE = 16;

/** @param {number} value */
export const swap16 = value=>((value & 0xff) << 8 | (value >>> 8) & 0xff) & 0xffff;

/** @param {number} value */
export const swap32 = value=>(
    (value & 0xff) << 24 | (value & 0xff00) << 8
    | (value >>> 8) & 0xff00 | (value >>> 24) & 0xff) >>> 0;

/**
 * @typedef {Object} Address
 * @property {number} host  Host order, so it compares and prints the obvious way.
 * @property {number} port  Host order.
 */

/**
 * Reads a sockaddr_in.
 *
 * A family that is not AF_INET is reported rather than corrected: a caller that
 * passed AF_INET6 or a zeroed structure has made a mistake this surface has to
 * answer for, and quietly reading it as IPv4 would hide that.
 *
 * @param {import('../../../system/port.js').Port} memory  the guest's, or a buffer's
 * @param {number} pointer
 * @returns {{ family: number, host: number, port: number } | null}
 */
export function readSockaddr(memory, pointer){
    if (pointer === 0)
    {
        return null;
    }
    // The port and the address are held in network order.
    return { family: memory.u16(pointer), port: swap16(memory.u16(pointer + 2)),
        host: swap32(memory.u32(pointer + 4)) };
}

/**
 * Writes a sockaddr_in, including the eight zero bytes.
 *
 * @param {import('../../../system/port.js').Port} memory  the guest's, or a buffer's
 * @param {number} pointer
 * @param {Address} address
 */
export function writeSockaddr(memory, pointer, address){
    const bytes = new Uint8Array(SOCKADDR_IN_SIZE);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, AF_INET, true);
    view.setUint16(2, address.port & 0xffff, false);
    view.setUint32(4, address.host >>> 0, false);
    memory.setBytes(pointer, bytes);
}

/** A number as an address's parts are written: hexadecimal, octal or decimal. */
const NUMBER = /^(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$/;
/** @param {string} text @returns {number} the number, or NaN */
export const numberOf = text=>(!NUMBER.test(text) ? NaN
    : /^0[0-7]+$/.test(text) ? parseInt(text, 8) : Number(text));

/**
 * One to four numbers with dots between, the last of them every byte the others left: "127.1" is
 * 127.0.0.1, and programs do rely on it.
 *
 * @param {string} text
 * @returns {number | null} host order
 */
export function parseHost(text){
    const parts = text.split('.').map(numberOf);
    const last = /** @type {number} */ (parts.pop());
    const room = 2 ** (8 * (4 - parts.length));
    // A number alone is cut to 32 bits; the last of several has to fit.
    if (parts.length > 3 || !parts.every(part=>part <= 0xff)
        || !(parts.length === 0 ? last >= 0 : last < room))
    {
        return null;
    }
    return (parts.reduce((sum, part)=>sum * 256 + part, 0) * room + last % room) >>> 0;
}

/**
 * An address as inet_addr reads it: what a blank parts from it is not looked at, and a blank alone
 * is the address 0.
 *
 * @param {string} text
 * @returns {number} host order, or INADDR_NONE
 */
export function parseAddress(text){
    return text === ' ' ? 0 : parseHost(text.split(/[ \t-\r]/, 1)[0]) ?? INADDR_NONE;
}

/** @param {number} host host order @returns {string} */
export function formatAddress(host){
    return [24, 16, 8, 0].map(shift=>(host >>> shift) & 0xff).join('.');
}

/**
 * The key an address is bound under.
 *
 * Datagram and stream sockets get separate key spaces, and that separation is
 * the whole of why a UDP discovery datagram cannot land in a TCP stream that
 * happens to share its port. Both protocols really do use the same port numbers
 * independently, so one space would be wrong as well as dangerous.
 *
 * @param {boolean} stream
 * @param {Address} address
 */
export const addressKey = (stream, address)=>
    `${stream ? 'tcp' : 'udp'}:${formatAddress(address.host)}:${address.port}`;
