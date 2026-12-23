/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * crypt32's conversions that need no store: bytes to and from base64 and hex
 * text (the PEM a TLS library reads a certificate from), a certificate's hash
 * by its CNG name, the in-place memory sealing a browser keeps a secret in,
 * the few extension structures a TLS stack decodes and encodes, and X.500
 * names from text.
 *
 * Every call with an out-buffer follows crypt32's size protocol: no buffer
 * asks for the size, a buffer too small is ERROR_MORE_DATA with the size
 * written, and the size is always written back.
 */

import { childrenOf, DerError, expect, readBitString, readBoolean, readInteger,
    readNode, readOid, readTime, TAG } from '../crypto/der.js';
import { parseSignerInfo } from '../crypto/pkcs7.js';
import { signerInfoBlock } from './signer-info.js';
import { createMd5, createSha1, createSha256, feedDigest } from '../crypto/digest.js';
import { derElement, oidContents, readGeneralNames } from '../crypto/x509.js';
import { NAME_STR, nameToString, stringToName } from './names.js';
import { blobBytes, certificateLayout, usagesAt } from './certificates.js';
import { wholeAddress } from '../common/pointers.js';
import { bufferPort, verifyGuestRange } from '../../../system/port.js';
import { fromBase64, toBase64 } from '../../../system/base64.js';
import { utf16z } from '../common/utf16.js';
import { utf8 } from '../../../system/text.js';
import { signed } from '../../../system/signature.js';

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_DATA = 13;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_MORE_DATA = 234;
const NTE_BAD_ALGID = 0x80090008;
const CRYPT_E_ASN1_BADTAG = 0x8009310b;
const CRYPT_E_INVALID_X500_STRING = 0x80092023;

/** CryptStringToBinary / CryptBinaryToString formats. */
const STRING = Object.freeze({
    BASE64HEADER: 0, BASE64: 1, BINARY: 2, BASE64REQUESTHEADER: 3, HEX: 4, HEXASCII: 5,
    BASE64_ANY: 6, ANY: 7, HEX_ANY: 8, BASE64X509CRLHEADER: 9, HEXADDR: 10,
    HEXASCIIADDR: 11, HEXRAW: 12, NOCRLF: 0x40000000, NOCR: 0x80000000,
});

/** The struct types handled, by their number (an LPCSTR below 0x10000) and their OID. */
const STRUCT = Object.freeze({ ALTERNATE_NAME: 12, KEY_USAGE: 14, BASIC_CONSTRAINTS2: 15,
    UTC_TIME: 17, CHOICE_OF_TIME: 30, ENHANCED_KEY_USAGE: 36, PKCS7_SIGNER_INFO: 500 });
const STRUCT_OIDS = new Map([
    ['2.5.29.17', STRUCT.ALTERNATE_NAME], ['2.5.29.18', STRUCT.ALTERNATE_NAME],
    ['2.5.29.7', STRUCT.ALTERNATE_NAME], ['2.5.29.8', STRUCT.ALTERNATE_NAME],
    ['2.5.29.15', STRUCT.KEY_USAGE], ['2.5.29.19', STRUCT.BASIC_CONSTRAINTS2],
    ['2.5.29.37', STRUCT.ENHANCED_KEY_USAGE],
    // szOID_RSA_signingTime: the signing time attribute's value, a UTCTime.
    ['1.2.840.113549.1.9.5', STRUCT.UTC_TIME],
]);
/** Milliseconds from 1601, FILETIME's epoch, to 1970. */
const FILETIME_EPOCH_MS = 11644473600000n;
const CRYPT_DECODE_ALLOC_FLAG = 0x8000;
/** The ALG_IDs CryptHashPublicKeyInfo hashes with, SHA-1 the default. */
const CALG_SHA1 = 0x8004;
const HASH_ALGORITHMS = new Map([[0x8003, createMd5], [CALG_SHA1, createSha1],
    [0x800c, createSha256]]);
const CRYPT_ENCODE_ALLOC_FLAG = 0x8000;

/** CERT_ALT_NAME_ENTRY's choices that hold a wide string, and the blob ones. */
const ALT_WIDE = new Set([2, 3, 7]);
const ALT_BLOB = new Set([5, 8]);

/** CryptProtectMemory's flags and block. */
const CRYPTPROTECTMEMORY_BLOCK_SIZE = 16;
const CRYPTPROTECTMEMORY_CROSS_PROCESS = 1;
const CRYPTPROTECTMEMORY_SAME_LOGON = 2;

/** The headers BASE64HEADER and its kin write and read. */
const HEADERS = Object.freeze({
    [STRING.BASE64HEADER]: 'CERTIFICATE',
    [STRING.BASE64REQUESTHEADER]: 'NEW CERTIFICATE REQUEST',
    [STRING.BASE64X509CRLHEADER]: 'X509 CRL',
});

/**
 * @typedef {Object} EncodingHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(bytes: number) => number} localAlloc
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** Size queries and short buffers need no encoding, even for an entire file.
 * @param {number} length @param {number} format @param {number} line
 */
function binaryUnits(length, format, line){
    switch (format)
    {
        case STRING.BINARY:
            return length;
        case STRING.HEXRAW:
            return length * 2;
        case STRING.HEX: {
            const rows = Math.ceil(length / 16);
            const middle = Math.floor(length / 16) + (length % 16 > 8 ? 1 : 0);
            return length * 3 - rows + middle + rows * line;
        }
        default:
            return Math.ceil(length / 3) * 4 + Math.ceil(length / 48) * line;
    }
}

/** @param {number} length @param {number} flags */
function binaryFormat(length, flags){
    const format = flags & 0xffff;
    const eol = (flags & STRING.NOCRLF) !== 0 ? '' : (flags & STRING.NOCR) !== 0 ? '\n' : '\r\n';
    let header = '';
    let footer = '';
    switch (format)
    {
        case STRING.BASE64HEADER:
        case STRING.BASE64REQUESTHEADER:
        case STRING.BASE64X509CRLHEADER: {
            const label = HEADERS[/** @type {0 | 3 | 9} */ (format)];
            const crlf = eol || '\r\n';
            header = '-----BEGIN ' + label + '-----' + crlf;
            footer = '-----END ' + label + '-----' + crlf;
            break;
        }
        case STRING.HEXRAW:
            footer = eol;
            break;
        case STRING.BINARY:
        case STRING.HEX:
        case STRING.BASE64:
            break;
        default:
            return null;
    }
    const units = binaryUnits(length, format, eol.length) + header.length + footer.length;
    return { format, eol, header, footer, units };
}

// A whole number of 64-column Base64 lines and of 16-byte hex rows.
const BINARY_BLOCK = 256 * 48;

/**
 * @param {import('../../../system/port.js').FoldBytes} fold
 * @param {number} at @param {number} length
 * @param {NonNullable<ReturnType<typeof binaryFormat>>} layout
 */
function binaryBlock(fold, at, length, { format, eol }){
    // Only the last one or two bytes of a triple cross a frame boundary.
    let carry = '';
    const body = fold(at, length, (text, offset, part)=>{
        if (format === STRING.BINARY)
        {
            return text + String.fromCharCode(...part);
        }
        if (format === STRING.HEX || format === STRING.HEXRAW)
        {
            for (let i = 0; i < part.length; i++)
            {
                const column = (offset + i) % 16;
                if (format === STRING.HEX && offset + i)
                {
                    text += column === 0 ? eol : column === 8 ? '  ' : ' ';
                }
                text += part[i].toString(16).padStart(2, '0');
            }
            return text;
        }
        let start = 0;
        if (carry)
        {
            while (carry.length < 3 && start < part.length)
            {
                carry += String.fromCharCode(part[start++]);
            }
            if (carry.length < 3)
            {
                return text;
            }
            text += btoa(carry);
            carry = '';
        }
        const end = part.length - (part.length - start) % 3;
        text += toBase64(part.subarray(start, end));
        for (let i = end; i < part.length; i++)
        {
            carry += String.fromCharCode(part[i]);
        }
        return text;
    }, '');
    if (format === STRING.BINARY || format === STRING.HEXRAW || format === STRING.HEX)
    {
        return format === STRING.HEX ? body + eol : body;
    }
    const base64 = body + (carry ? btoa(carry) : '');
    if (!eol)
    {
        return base64;
    }
    let lines = '';
    for (let i = 0; i < base64.length; i += 64)
    {
        lines += base64.slice(i, i + 64) + eol;
    }
    return lines;
}

/**
 * Every format writes at least one unit per byte. For overlapping buffers
 * write the prefix that ends before the next unread byte forwards and the
 * rest backwards. The block straddling the crossing is read last. The
 * header, footer and terminator can overwrite input only after all reads.
 *
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} source @param {number} count @param {number} target @param {boolean} wide
 * @param {NonNullable<ReturnType<typeof binaryFormat>>} layout
 */
function writeBinary(guest, source, count, target, wide, layout){
    const { header, footer, units } = layout;
    const width = wide ? 2 : 1;
    const end = target + units * width;
    verifyGuestRange(guest, target, (units + 1) * width, 'write');
    const start = target + header.length * width;
    const stride = binaryUnits(BINARY_BLOCK, layout.format, layout.eol.length) * width;
    let first = 0;
    let last = Math.ceil(count / BINARY_BLOCK) - 1;
    while (first <= last)
    {
        const forward = start + (first + 1) * stride <= source + (first + 1) * BINARY_BLOCK
            || start >= source + count;
        const index = forward ? first++ : last--;
        const offset = index * BINARY_BLOCK;
        const text = binaryBlock(guest.foldBytes, source + offset,
            Math.min(BINARY_BLOCK, count - offset), layout);
        guest.setText(start + index * stride, text, wide, text.length, false);
    }
    if (header)
    {
        guest.setText(target, header, wide, header.length, false);
    }
    guest.setText(end - footer.length * width, footer, wide);
}

/**
 * @param {Uint8Array} bytes @param {number} flags
 * @returns {string | null} null for a format not known.
 */
export function binaryToString(bytes, flags){
    const layout = binaryFormat(bytes.length, flags);
    if (!layout)
    {
        return null;
    }
    const { foldBytes } = bufferPort(bytes);
    let result = layout.header;
    for (let at = 0; at < bytes.length; at += BINARY_BLOCK)
    {
        result += binaryBlock(foldBytes, at, Math.min(BINARY_BLOCK, bytes.length - at), layout);
    }
    return result + layout.footer;
}

/**
 * Text in one of CryptStringToBinary's formats as bytes, with the format it
 * turned out to be (the _ANY formats try theirs in turn).
 *
 * @param {string} text @param {number} format
 * @returns {{ bytes: Uint8Array, format: number } | null}
 */
export function stringToBinary(text, format){
    /** @param {string} body */
    const base64 = body=>{
        const clean = body.replace(/[\s]/g, '');
        if (clean === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1)
        {
            return null;
        }
        try
        {
            return fromBase64(clean);
        }
        catch {
            return null;
        }
    };
    /** @param {number} which */
    const withHeader = which=>{
        const match = /-----BEGIN ([^-]+)-----([\s\S]*?)-----END \1-----/.exec(text);
        if (!match)
        {
            return null;
        }
        const label = HEADERS[/** @type {0 | 3 | 9} */ (which)];
        if (which !== STRING.BASE64HEADER && match[1] !== label)
        {
            return null;
        }
        return base64(match[2]);
    };
    /** @param {string} body */
    const hexText = body=>{
        const clean = body.replace(/\s/g, '');
        return clean.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(clean) && clean !== ''
            ? Uint8Array.from(clean.match(/../g) ?? [], pair=>parseInt(pair, 16)) : null;
    };
    /** @type {(number)[]} */
    const tries = format === STRING.BASE64_ANY ? [STRING.BASE64HEADER, STRING.BASE64]
        : format === STRING.ANY ? [STRING.BASE64HEADER, STRING.BASE64, STRING.BINARY]
            : format === STRING.HEX_ANY ? [STRING.HEX, STRING.HEXRAW] : [format];
    for (const one of tries)
    {
        const bytes = one === STRING.BASE64 ? base64(text)
            : one === STRING.BASE64HEADER || one === STRING.BASE64REQUESTHEADER
                || one === STRING.BASE64X509CRLHEADER ? withHeader(one)
                : one === STRING.BINARY ? Uint8Array.from(text, ch=>ch.charCodeAt(0) & 0xff)
                    : one === STRING.HEX || one === STRING.HEXRAW ? hexText(text) : null;
        if (bytes)
        {
            return { bytes, format: one };
        }
    }
    return null;
}

/** @param {EncodingHost} host */
export function createEncodingFunctions(host){
    const { guest } = host;
    const { publicKey: K } = certificateLayout(guest.pointerSize);
    /** @param {number} code @param {number} [value] */
    const fail = (code, value = 0)=>{
        host.setLastError(code);
        return value;
    };

    /**
     * Writes `bytes` to `out` under the size protocol, the size at `size`.
     *
     * @param {Uint8Array} bytes @param {number} out @param {number} size
     */
    const answerBytes = (bytes, out, size)=>{
        if (out === 0)
        {
            guest.set32(size, bytes.length);
            return 1;
        }
        if (guest.u32(size) < bytes.length)
        {
            guest.set32(size, bytes.length);
            return fail(ERROR_MORE_DATA);
        }
        guest.setBytes(out, bytes);
        guest.set32(size, bytes.length);
        return 1;
    };

    /** @param {boolean} wide */
    const stringToBinaryCall = wide=>({
        argBytes: 28,
        /** @param {number[]} args */
        handler: ([pointer, count, flags, out, size, skip, used])=>{
            if (!pointer || !size)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const limit = (count >>> 0) === 0 ? 0x100000 : count >>> 0;
            const read = guest.text(pointer, wide, wide ? limit * 2 : limit);
            const text = (count >>> 0) === 0 ? read : read.slice(0, count >>> 0);
            const found = stringToBinary(text, flags & 0xffff);
            if (!found)
            {
                return fail(ERROR_INVALID_DATA);
            }
            if (skip !== 0)
            {
                const begin = text.indexOf('-----BEGIN');
                guest.set32(skip,
                    found.format === STRING.BASE64HEADER && begin > 0 ? begin : 0);
            }
            if (used !== 0)
            {
                guest.set32(used, found.format);
            }
            return answerBytes(found.bytes, out, size);
        },
    });

    /** @param {boolean} wide */
    const binaryToStringCall = wide=>({
        argBytes: 20,
        /** @param {number[]} args */
        handler: ([pointer, length, flags, out, size])=>{
            if (!size || (!pointer && (length >>> 0) !== 0))
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const count = length >>> 0;
            const source = wholeAddress(pointer);
            if (count)
            {
                verifyGuestRange(guest, source, count);
            }
            const layout = binaryFormat(count, flags);
            if (!layout)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            if (!out || guest.u32(size) < layout.units + 1)
            {
                guest.set32(size, layout.units + 1);
                return out ? fail(ERROR_MORE_DATA) : 1;
            }
            const target = wholeAddress(out);
            writeBinary(guest, source, count, target, wide, layout);
            guest.set32(size, layout.units);
            return 1;
        },
    });

    // The process's sealing key, and the one every process of the machine
    // shares for the cross-process and same-logon flags.
    const processKey = crypto.getRandomValues(new Uint8Array(32));
    const machineKey = utf8.encode('crypt32 CryptProtectMemory machine');
    /**
     * XORs a buffer with a keystream from the key: protecting and unprotecting
     * are the same operation, and the length never changes, as the API needs.
     *
     */
    const sealMemory = ()=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([pointer, length, scope])=>{
            if ((length >>> 0) % CRYPTPROTECTMEMORY_BLOCK_SIZE !== 0 || !pointer)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const key = (scope & (CRYPTPROTECTMEMORY_CROSS_PROCESS | CRYPTPROTECTMEMORY_SAME_LOGON))
                !== 0 ? machineKey : processKey;
            // A physical split can land in the middle of the digest stream.
            let previous = -1;
            /** @type {Uint8Array} */
            let stream;
            guest.writeInto(pointer, length >>> 0, (chunk, offset)=>{
                for (let at = 0; at < chunk.length;)
                {
                    const block = (offset + at) >>> 5;
                    if (block !== previous)
                    {
                        const digest = createSha256();
                        digest.update(key);
                        digest.update(Uint8Array.of(block & 0xff, (block >> 8) & 0xff,
                            (block >> 16) & 0xff, block >>> 24));
                        stream = digest.digest();
                        previous = block;
                    }
                    const from = (offset + at) & 31;
                    const count = Math.min(32 - from, chunk.length - at);
                    for (let i = 0; i < count; i++)
                    {
                        chunk[at++] ^= stream[from + i];
                    }
                }
            }, true);
            return 1;
        },
    });

    /** An LPCSTR struct type for a report. @param {number} pointer */
    const structName = pointer=>(wholeAddress(pointer) < 0x10000 ? String(wholeAddress(pointer))
        : guest.cstr(pointer, 128));
    /** The struct type an LPCSTR names, or -1. @param {number} pointer */
    const structOf = pointer=>(wholeAddress(pointer) < 0x10000 ? wholeAddress(pointer)
        : STRUCT_OIDS.get(guest.cstr(pointer, 128)) ?? -1);

    /**
     * Lays out a decoded structure: `build` is given a writer of trailing
     * data (strings, blobs) and answers the fixed part as dwords, each a
     * number, `{ tail: n }` (an offset into the trailing data) or `{ self: n }`
     * (a byte offset into the fixed part itself, where an array of entries is
     * laid inline); both are made absolute once the base is known.
     *
     * @param {(tail: { bytes: (data: Uint8Array) => number }) =>
     *     (number | { tail: number } | { self: number })[]} build
     */
    const layOut = build=>{
        /** @type {Uint8Array[]} */
        const pieces = [];
        let tailSize = 0;
        const fixed = build({
            bytes: data=>{
                const at = tailSize;
                pieces.push(data);
                tailSize += (data.length + 3) & ~3;
                return at;
            },
        });
        return (/** @type {number} */ base)=>{
            const out = new Uint8Array(fixed.length * 4 + tailSize);
            const view = new DataView(out.buffer);
            const tailBase = fixed.length * 4;
            fixed.forEach((value, index)=>view.setUint32(index * 4, (typeof value === 'number'
                ? value : 'tail' in value ? base + tailBase + value.tail : base + value.self) >>> 0,
            true));
            let at = tailBase;
            for (const piece of pieces)
            {
                out.set(piece, at);
                at += (piece.length + 3) & ~3;
            }
            return out;
        };
    };

    /** @param {string} text */
    const wideZ = text=>{
        return utf16z(text);
    };
    /** @param {string} text */
    const asciiZ = text=>Uint8Array.from([...text, '\0'], ch=>ch.charCodeAt(0));

    /**
     * A structure's layout for the DER `bytes`, or null for a struct type not decoded.
     *
     * @param {number} type @param {Uint8Array} bytes
     * @returns {((base: number) => Uint8Array) | null}
     */
    const decode = (type, bytes)=>{
        const root = readNode(bytes);
        if (root.end !== bytes.length)
        {
            throw new DerError('bytes after the value');
        }
        switch (type)
        {
            case STRUCT.BASIC_CONSTRAINTS2: {
                // CERT_BASIC_CONSTRAINTS2_INFO: fCA, fPathLenConstraint, dwPathLenConstraint.
                const [first, second] = childrenOf(expect(root, TAG.SEQUENCE, 'constraints'));
                const ca = first?.tag === TAG.BOOLEAN && readBoolean(first);
                const length = first?.tag === TAG.INTEGER ? first : second;
                return layOut(()=>[ca ? 1 : 0, length ? 1 : 0,
                    length ? Number(readInteger(length)) : 0]);
            }
            case STRUCT.ENHANCED_KEY_USAGE: {
                // CERT_ENHKEY_USAGE: cUsageIdentifier, rgpszUsageIdentifier.
                const usages = childrenOf(expect(root, TAG.SEQUENCE, 'usages')).map(readOid);
                // The array of string pointers is laid inline after the two fields.
                return layOut(tail=>[usages.length, { self: 8 },
                    ...usages.map(usage=>({ tail: tail.bytes(asciiZ(usage)) }))]);
            }
            case STRUCT.KEY_USAGE: {
                // CRYPT_BIT_BLOB: cbData, pbData, cUnusedBits.
                const { bits, unused } = readBitString(root);
                return layOut(tail=>[bits.length, { tail: tail.bytes(bits.slice()) }, unused]);
            }
            case STRUCT.ALTERNATE_NAME: {
                // CERT_ALT_NAME_INFO: cAltEntry, rgAltEntry of CERT_ALT_NAME_ENTRY
                // (dwAltNameChoice, then a string pointer or a blob).
                const names = readGeneralNames(bytes);
                return layOut(tail=>[names.length, { self: 8 }, ...names.flatMap(name=>{
                    const choice = name.choice + 1;
                    if (ALT_WIDE.has(choice))
                    {
                        return [choice,
                            { tail: tail.bytes(wideZ(String.fromCharCode(...name.raw))) }, 0];
                    }
                    if (ALT_BLOB.has(choice))
                    {
                        return [choice, name.raw.length, { tail: tail.bytes(name.raw.slice()) }];
                    }
                    if (choice === 9)
                    {
                        const oid = readOid(readNode(derElement(TAG.OID, name.raw)));
                        return [choice, { tail: tail.bytes(asciiZ(oid)) }, 0];
                    }
                    return [choice, 0, 0];
                })]);
            }
            case STRUCT.UTC_TIME:
            case STRUCT.CHOICE_OF_TIME: {
                // A FILETIME: 100-nanosecond intervals since 1601. A UTCTime
                // alone for PKCS_UTC_TIME; either kind for the choice.
                if (type === STRUCT.UTC_TIME && root.tag !== TAG.UTC_TIME)
                {
                    throw new DerError('not a UTCTime');
                }
                const ticks = (BigInt(readTime(root)) + FILETIME_EPOCH_MS) * 10000n;
                const out = new Uint8Array(8);
                new DataView(out.buffer).setBigUint64(0, ticks, true);
                return ()=>out;
            }
            case STRUCT.PKCS7_SIGNER_INFO: {
                const signer = parseSignerInfo(root);
                return base=>signerInfoBlock(signer, base);
            }
            default:
                return null;
        }
    };

    /**
     * The DER for a structure in guest memory, or null for a type not encoded.
     *
     * @param {number} type @param {number} pointer
     */
    const encode = (type, pointer)=>{
        switch (type)
        {
            case STRUCT.BASIC_CONSTRAINTS2: {
                const parts = [];
                if (guest.u32(pointer) !== 0)
                {
                    parts.push(Uint8Array.of(TAG.BOOLEAN, 1, 0xff));
                }
                if (guest.u32(pointer + 4) !== 0)
                {
                    const value = guest.u32(pointer + 8);
                    /** @type {number[]} */
                    const octets = [];
                    for (let left = value; ; left = Math.floor(left / 256))
                    {
                        octets.unshift(left & 0xff);
                        if (left < 256)
                        {
                            break;
                        }
                    }
                    if (octets[0] & 0x80)
                    {
                        octets.unshift(0);
                    }
                    parts.push(derElement(TAG.INTEGER, Uint8Array.from(octets)));
                }
                return derElement(TAG.SEQUENCE, ...parts);
            }
            case STRUCT.ENHANCED_KEY_USAGE: {
                const oids = usagesAt(guest, pointer, 256)
                    .map(oid=>derElement(TAG.OID, oidContents(oid)));
                return derElement(TAG.SEQUENCE, ...oids);
            }
            default:
                return null;
        }
    };

    /**
     * CertNameToStrA/W at one width: a string always, the empty one for a name that does
     * not decode.
     *
     * @param {boolean} wide
     */
    const nameToStr = wide=>({
        argBytes: 20,
        noRoom: 0,
        /** @param {number[]} args */
        handler: ([, name, type, out, room])=>{
            let text = '';
            try
            {
                text = nameToString(blobBytes(guest, name), type >>> 0);
            }
            catch (e){
                if (!(e instanceof DerError))
                {
                    throw e;
                }
                fail(CRYPT_E_ASN1_BADTAG);
            }
            return !out || (room >>> 0) === 0 ? text.length + 1
                : guest.setText(out, text, wide, room >>> 0) + 1;
        },
    });

    /** CertStrToNameA/W at one width. @param {boolean} wide */
    const strToName = wide=>({
        argBytes: 28,
        /** @param {number[]} args */
        handler: ([, text, type, , out, size, error])=>{
            if (!text || !size)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const string = guest.text(text, wide, wide ? 0x10000 : 0x8000);
            const kind = (type >>> 0) & 0xffff;
            if (kind !== NAME_STR.X500 && kind !== NAME_STR.OID && kind !== NAME_STR.SIMPLE
                && kind !== 0)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const parsed = stringToName(string, type >>> 0);
            if ('error' in parsed)
            {
                if (error !== 0)
                {
                    guest.setPtr(error, text + parsed.error * (wide ? 2 : 1));
                }
                return fail(CRYPT_E_INVALID_X500_STRING);
            }
            if (error !== 0)
            {
                guest.setPtr(error, 0);
            }
            return answerBytes(parsed.encoded, out, size);
        },
    });

    const functions = {
        CryptStringToBinaryA: signed(
            'BOOL CryptStringToBinaryA(LPCSTR pszString, DWORD cchString, DWORD dwFlags, '
                + 'BYTE *pbBinary, DWORD *pcbBinary, DWORD *pdwSkip, DWORD *pdwFlags)',
            stringToBinaryCall(false)),
        CryptStringToBinaryW: signed(
            'BOOL CryptStringToBinaryW(LPCSTR pszString, DWORD cchString, DWORD dwFlags, '
                + 'BYTE *pbBinary, DWORD *pcbBinary, DWORD *pdwSkip, DWORD *pdwFlags)',
            stringToBinaryCall(true)),

        CryptBinaryToStringA: signed(
            'BOOL CryptBinaryToStringA(const BYTE *pbBinary, '
                + 'DWORD cbBinary, DWORD dwFlags, LPSTR pszString, DWORD *pcchString)',
            binaryToStringCall(false)),
        CryptBinaryToStringW: signed(
            'BOOL CryptBinaryToStringW(const BYTE *pbBinary, '
                + 'DWORD cbBinary, DWORD dwFlags, LPSTR pszString, DWORD *pcchString)',
            binaryToStringCall(true)),

        CryptHashCertificate2: {
            sig: 'BOOL CryptHashCertificate2(LPCWSTR pwszCNGHashAlgid, DWORD dwFlags, '
                + 'void *pvReserved, const BYTE *pbEncoded, DWORD cbEncoded, '
                + 'BYTE *pbComputedHash, DWORD *pcbComputedHash)',
            /** @param {number[]} args */
            handler: ([algorithm, , , pointer, length, out, size])=>{
                if (!algorithm || !size)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const name = guest.wstr(algorithm, 64 * 2).toUpperCase();
                const make = { SHA1: createSha1, SHA256: createSha256, MD5: createMd5 }[name];
                if (!make)
                {
                    return fail(NTE_BAD_ALGID);
                }
                const digest = make();
                if ((length >>> 0) > 0)
                {
                    guest.foldBytes(pointer, length >>> 0, feedDigest, digest);
                }
                return answerBytes(digest.digest(), out, size);
            },
        },

        CryptProtectMemory: signed(
            'BOOL CryptProtectMemory(LPVOID pDataIn, DWORD cbDataIn, '
                + 'DWORD dwFlags)',
            sealMemory()),
        CryptUnprotectMemory: signed(
            'BOOL CryptUnprotectMemory(LPVOID pDataIn, '
                + 'DWORD cbDataIn, DWORD dwFlags)',
            sealMemory()),

        /**
         * With CRYPT_DECODE_ALLOC_FLAG the structure is a LocalAlloc block
         * whose address goes to pvStructInfo.
         */
        CryptDecodeObjectEx: {
            sig: 'BOOL CryptDecodeObjectEx(DWORD dwCertEncodingType, LPCSTR lpszStructType, '
                + 'const BYTE *pbEncoded, DWORD cbEncoded, DWORD dwFlags, '
                + 'PCRYPT_DECODE_PARA pDecodePara, void *pvStructInfo, DWORD *pcbStructInfo)',
            /** @param {number[]} args */
            handler: ([, structType, pointer, length, flags, , out, size])=>{
                if (!pointer || !size && ((flags >>> 0)
                    & CRYPT_DECODE_ALLOC_FLAG) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const type = structOf(structType);
                /** @type {((base: number) => Uint8Array) | null} */
                let build;
                try
                {
                    build = type < 0 ? null
                        // A copy: what decode builds is written after an allocation.
                        : decode(type, guest.snapshot(pointer, length >>> 0));
                }
                catch (e){
                    if (!(e instanceof DerError))
                    {
                        throw e;
                    }
                    return fail(CRYPT_E_ASN1_BADTAG);
                }
                if (!build)
                {
                    host.divergence?.('CryptDecodeObjectEx',
                        `struct type ${structName(structType)} is not decoded`);
                    return fail(ERROR_FILE_NOT_FOUND);
                }
                const size0 = build(0).length;
                if (((flags >>> 0) & CRYPT_DECODE_ALLOC_FLAG) !== 0)
                {
                    const block = host.localAlloc(size0);
                    guest.setBytes(block, build(block));
                    guest.setPtr(out, block);
                    if (size !== 0)
                    {
                        guest.set32(size, size0);
                    }
                    return 1;
                }
                if (!out)
                {
                    guest.set32(size, size0);
                    return 1;
                }
                if (guest.u32(size) < size0)
                {
                    guest.set32(size, size0);
                    return fail(ERROR_MORE_DATA);
                }
                guest.setBytes(out, build(out));
                guest.set32(size, size0);
                return 1;
            },
        },

        CryptEncodeObjectEx: {
            sig: 'BOOL CryptEncodeObjectEx(DWORD dwCertEncodingType, LPCSTR lpszStructType, '
                + 'const void *pvStructInfo, DWORD dwFlags, PCRYPT_ENCODE_PARA pEncodePara, '
                + 'void *pvEncoded, DWORD *pcbEncoded)',
            /** @param {number[]} args */
            handler: ([, structType, info, flags, , out, size])=>{
                if (!info)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const type = structOf(structType);
                const bytes = type < 0 ? null : encode(type, info);
                if (!bytes)
                {
                    host.divergence?.('CryptEncodeObjectEx',
                        `struct type ${structName(structType)} is not encoded`);
                    return fail(ERROR_FILE_NOT_FOUND);
                }
                if (((flags >>> 0) & CRYPT_ENCODE_ALLOC_FLAG) !== 0)
                {
                    const block = host.localAlloc(bytes.length);
                    guest.setBytes(block, bytes);
                    guest.setPtr(out, block);
                    if (size !== 0)
                    {
                        guest.set32(size, bytes.length);
                    }
                    return 1;
                }
                if (!size)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                return answerBytes(bytes, out, size);
            },
        },

        CertNameToStrA: signed(
            'DWORD CertNameToStrA(DWORD dwCertEncodingType, PCERT_NAME_BLOB pName, '
                + 'DWORD dwStrType, LPSTR psz, DWORD csz)',
            nameToStr(false)),
        CertNameToStrW: signed(
            'DWORD CertNameToStrW(DWORD dwCertEncodingType, PCERT_NAME_BLOB pName, '
                + 'DWORD dwStrType, LPWSTR psz, DWORD csz)',
            nameToStr(true)),

        CertStrToNameA: signed(
            'BOOL CertStrToNameA(DWORD dwCertEncodingType, '
                + 'LPCSTR pszX500, DWORD dwStrType, void *pvReserved, BYTE *pbEncoded, '
                + 'DWORD *pcbEncoded, LPCSTR *ppszError)',
            strToName(false)),
        CertStrToNameW: signed(
            'BOOL CertStrToNameW(DWORD dwCertEncodingType, '
                + 'LPCSTR pszX500, DWORD dwStrType, void *pvReserved, BYTE *pbEncoded, '
                + 'DWORD *pcbEncoded, LPCSTR *ppszError)',
            strToName(true)),
    };

    return {
        ...functions,

        /** CryptDecodeObjectEx into the caller's buffer, never allocating. */
        CryptDecodeObject: {
            sig: 'BOOL CryptDecodeObject(DWORD dwCertEncodingType, LPCSTR lpszStructType, '
                + 'const BYTE *pbEncoded, DWORD cbEncoded, DWORD dwFlags, void *pvStructInfo, '
                + 'DWORD *pcbStructInfo)',
            /** @param {number[]} args */
            handler: ([encoding, structType, pointer, length, flags, out, size])=>
                functions.CryptDecodeObjectEx.handler([encoding, structType, pointer, length,
                    (flags >>> 0) & ~CRYPT_DECODE_ALLOC_FLAG, 0, out, size]),
        },

        /**
         * The digest of the key's DER encoding, SubjectPublicKeyInfo: SHA-1
         * when no algorithm is named, MD5 or SHA-256 when one is.
         */
        CryptHashPublicKeyInfo: {
            sig: 'BOOL CryptHashPublicKeyInfo(HCRYPTPROV_LEGACY hCryptProv, ALG_ID Algid, '
                + 'DWORD dwFlags, DWORD dwCertEncodingType, PCERT_PUBLIC_KEY_INFO pInfo, '
                + 'BYTE *pbComputedHash, DWORD *pcbComputedHash)',
            /** @param {number[]} args */
            handler: ([, algorithm, , , info, out, size])=>{
                if (!info || !size)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const make = HASH_ALGORITHMS.get((algorithm >>> 0) || CALG_SHA1);
                if (!make)
                {
                    return fail(NTE_BAD_ALGID);
                }
                const at = info;
                const oid = guest.cstr(guest.ptr(at), 128);
                const given = blobBytes(guest, at + K.parameters);
                const parameters = given.length === 0 ? derElement(TAG.NULL) : given;
                const encoded = derElement(TAG.SEQUENCE,
                    derElement(TAG.SEQUENCE, derElement(TAG.OID, oidContents(oid)), parameters),
                    derElement(TAG.BIT_STRING, Uint8Array.of(guest.u32(at + K.unused) & 7),
                        blobBytes(guest, at + K.bits)));
                const digest = make();
                digest.update(encoded);
                return answerBytes(digest.digest(), out, size);
            },
        },
    };
}
