/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields } from '../../../system/port.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import { utf16z } from '../common/utf16.js';

/**
 * The credential manager: what a program saves a user name and a password
 * under, by target and type, and reads back. The store is the session's --
 * CredGetSessionTypes says so for every type it keeps -- so nothing a program
 * saves outlives the run, and nothing is written to the volume in the clear.
 *
 * A credential handed out is one block the caller gives to CredFree: the
 * CREDENTIAL and every string and byte it points to. A domain password is
 * kept and matched but never read back: the system uses it to log on, and a
 * program reading it gets none.
 *
 * CredMarshalCredential's text is "@@", the kind, and the structure's bytes
 * six bits to a character, lowest bits first, from an alphabet of its own.
 */

const ERROR_INVALID_PARAMETER = 87;
const ERROR_INVALID_FLAGS = 1004;
const ERROR_NOT_FOUND = 1168;
const ERROR_BAD_USERNAME = 2202;

/** CRED_TYPE_*: GENERIC .. DOMAIN_EXTENDED, and the bound past them. */
const CRED_TYPE_GENERIC = 1;
const CRED_TYPE_DOMAIN_PASSWORD = 2;
const CRED_TYPE_MAXIMUM = 7;
/** CRED_PERSIST_*: none, the session, the machine, the roaming profile. */
const CRED_PERSIST_SESSION = 1;
const CRED_PERSIST_ENTERPRISE = 3;

/** CREDENTIALA, whose strings and blob it points to. */
const CREDENTIALA = struct([['FLAGS', 'u32'], ['TYPE', 'u32'], ['TARGET', 'ptr'],
    ['COMMENT', 'ptr'], ['WRITTEN', 'u32', 2], ['BLOB_SIZE', 'u32'], ['BLOB', 'ptr'],
    ['PERSIST', 'u32'], ['ATTRIBUTE_COUNT', 'u32'], ['ATTRIBUTES', 'ptr'], ['ALIAS', 'ptr'],
    ['USER', 'ptr']]);

/** CRED_MARSHAL_TYPE: a certificate's hash, and a user name for a target. */
const CertCredential = 1;
const UsernameTargetCredential = 2;
/** CERT_CREDENTIAL_INFO: its size and a SHA-1 hash. */
const CERT_INFO_SIZE = 24;
const CERT_HASH_LENGTH = 20;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#-';

/**
 * @param {number | import('../../../system/port.js').GuestFields} bytes
 *     The four-byte count or the payload, each encoded independently.
 * @returns {string} six bits to a character, lowest first
 */
const encode = bytes=>{
    let text = '';
    let bits = 0;
    let held = 0;
    const length = typeof bytes === 'number' ? 4 : bytes.byteLength;
    for (let i = 0; i < length; i++)
    {
        const byte = typeof bytes === 'number' ? (bytes >>> (8 * i)) & 0xff : bytes.getUint8(i);
        held |= byte << bits;
        bits += 8;
        while (bits >= 6)
        {
            text += ALPHABET[held & 63];
            held >>>= 6;
            bits -= 6;
        }
    }
    return bits > 0 ? text + ALPHABET[held & 63] : text;
};

/**
 * @param {string} text @param {number} length  The bytes it holds.
 * @returns {Uint8Array | null} null when a character is not one of the alphabet's
 */
const decode = (text, length)=>{
    const bytes = new Uint8Array(length);
    let bits = 0;
    let held = 0;
    let at = 0;
    for (const char of text)
    {
        const value = ALPHABET.indexOf(char);
        if (value < 0)
        {
            return null;
        }
        held |= value << bits;
        bits += 6;
        if (bits >= 8 && at < length)
        {
            bytes[at++] = held & 0xff;
            held >>>= 8;
            bits -= 8;
        }
    }
    return bytes;
};

/** @param {number} bytes @returns {number} the characters that many bytes take */
const charsFor = bytes=>Math.ceil(bytes * 8 / 6);

/**
 * What a marshalled credential's text says: its kind, read whenever the text
 * has one, and its structure's bytes when the rest is well formed.
 *
 * @param {string} text
 * @returns {{ kind: number, cert?: Uint8Array, user?: string }}
 */
export const unmarshal = text=>{
    if (!text.startsWith('@@') || text.length < 3)
    {
        return { kind: 0 };
    }
    const kind = ALPHABET.indexOf(text[2]);
    if (kind < 0)
    {
        return { kind: 0 };
    }
    const body = text.slice(3);
    if (kind === CertCredential)
    {
        const cert = body.length === charsFor(CERT_HASH_LENGTH)
            ? decode(body, CERT_HASH_LENGTH) : null;
        return cert ? { kind, cert } : { kind };
    }
    if (kind === UsernameTargetCredential && body.length >= 6)
    {
        const head = decode(body.slice(0, 6), 4);
        const size = head ? new DataView(head.buffer).getUint32(0, true) : 0;
        const rest = body.slice(6);
        if (size === 0 || size % 2 !== 0 || size > 0xffff || rest.length !== charsFor(size))
        {
            return { kind };
        }
        const name = decode(rest, size);
        if (!name)
        {
            return { kind };
        }
        const units = new Uint16Array(name.buffer, 0, size / 2);
        return { kind, user: String.fromCharCode(...units) };
    }
    return { kind };
};

/**
 * @typedef {Object} Credential
 * @property {number} flags
 * @property {number} type
 * @property {string} target
 * @property {string | null} comment
 * @property {Uint8Array} blob
 * @property {number} persist
 * @property {string | null} alias
 * @property {string | null} user
 * @property {[number, number]} written  FILETIME, low and high.
 */

/**
 * @typedef {Object} CredHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(code: number) => void} setLastError
 * @property {(bytes: number) => number} allocate  What CredFree gives back.
 * @property {(address: number) => void} [release]
 * @property {() => [number, number]} [now]  The wall clock as a FILETIME.
 */

/**
 * Builds the function table: name -> { argBytes, handler }.
 *
 * @param {CredHost} host
 */
export function createCredFunctions(host){
    const { guest } = host;
    const width = pointerWidth(guest.pointerSize);
    const CREDENTIAL = CREDENTIALA.at(width.size);
    /** @type {Credential[]} */
    const store = [];

    /** @param {number} code */
    const fail = code=>{
        host.setLastError(code);
        return 0;
    };
    /** @param {string} text */
    const ansi = text=>new Uint8Array([...text].map(char=>char.charCodeAt(0) & 0xff).concat(0));

    /** @param {number} type */
    const validType = type=>type >= CRED_TYPE_GENERIC && type < CRED_TYPE_MAXIMUM;

    /** @param {string} target @param {number} type */
    const find = (target, type)=>store.findIndex(entry=>entry.type === type
        && entry.target.toUpperCase() === target.toUpperCase());

    /**
     * A CREDENTIALA, in the block given, with its strings and blob after the
     * structure -- at `at`; the pointers are absolute. A domain password's
     * blob stays with the system.
     *
     * @param {Credential} entry @param {number} base @param {number} at
     * @returns {{ bytes: Uint8Array, size: number }}
     */
    const layout = (entry, base, at)=>{
        /** @type {[number, Uint8Array][]} */
        const parts = [];
        const head = new Uint8Array(CREDENTIAL.SIZE);
        const view = new DataView(head.buffer);
        let next = at + CREDENTIAL.SIZE;
        /** @param {number} slot @param {Uint8Array | null} bytes */
        const place = (slot, bytes)=>{
            if (bytes === null)
            {
                return;
            }
            width.set(view, slot, base + next);
            parts.push([next, bytes]);
            next += bytes.length + width.size - 1 & -width.size;
        };
        view.setUint32(CREDENTIAL.FLAGS, entry.flags, true);
        view.setUint32(CREDENTIAL.TYPE, entry.type, true);
        place(CREDENTIAL.TARGET, ansi(entry.target));
        place(CREDENTIAL.COMMENT, entry.comment === null ? null : ansi(entry.comment));
        view.setUint32(CREDENTIAL.WRITTEN, entry.written[0], true);
        view.setUint32(CREDENTIAL.WRITTEN + 4, entry.written[1], true);
        const hidden = entry.type === CRED_TYPE_DOMAIN_PASSWORD || entry.blob.length === 0;
        view.setUint32(CREDENTIAL.BLOB_SIZE, hidden ? 0 : entry.blob.length, true);
        place(CREDENTIAL.BLOB, hidden ? null : entry.blob);
        view.setUint32(CREDENTIAL.PERSIST, entry.persist, true);
        place(CREDENTIAL.ALIAS, entry.alias === null ? null : ansi(entry.alias));
        place(CREDENTIAL.USER, entry.user === null ? null : ansi(entry.user));
        const bytes = new Uint8Array(next - at);
        bytes.set(head, 0);
        for (const [offset, part] of parts)
        {
            bytes.set(part, offset - at);
        }
        return { bytes, size: next - at };
    };

    /** @param {Credential} entry @returns {number} the credential, in a block of its own */
    const handOut = entry=>{
        const size = layout(entry, 0, 0).size;
        const base = host.allocate(size);
        guest.setBytes(base, layout(entry, base, 0).bytes);
        return base;
    };

    /**
     * An array of credential pointers, the credentials behind it, in one block.
     *
     * @param {Credential[]} entries
     */
    const handOutAll = entries=>{
        const sizes = entries.map(entry=>layout(entry, 0, 0).size);
        const total = entries.length * width.size + sizes.reduce((sum, size)=>sum + size, 0);
        const base = host.allocate(total);
        const bytes = new Uint8Array(total);
        const view = new DataView(bytes.buffer);
        let at = entries.length * width.size;
        entries.forEach((entry, index)=>{
            width.set(view, index * width.size, base + at);
            bytes.set(layout(entry, base, at).bytes, at);
            at += sizes[index];
        });
        guest.setBytes(base, bytes);
        return base;
    };

    /** @param {string} filter @param {string} target  A prefix and a star, or the target. */
    const matches = (filter, target)=>(filter.endsWith('*')
        ? target.toUpperCase().startsWith(filter.slice(0, -1).toUpperCase())
        : target.toUpperCase() === filter.toUpperCase());

    return {
        /**
         * Kept under its target and type, over one already there. A domain
         * credential names the account it logs on as.
         */
        CredWriteA: {
            sig: 'BOOL CredWriteA(PCREDENTIALA Credential, DWORD Flags)',
            /** @param {number[]} args */
            handler: ([credential])=>{
                if (wholeAddress(credential) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                /** @param {number} slot */
                const field = slot=>guest.u32(credential + slot);
                /** @param {number} slot */
                const textIn = slot=>
                    guest.optionalText(guest.ptr(credential + slot), false, 0x8000);
                const type = field(CREDENTIAL.TYPE);
                const target = textIn(CREDENTIAL.TARGET);
                const persist = field(CREDENTIAL.PERSIST);
                if (!validType(type) || target === null || persist < CRED_PERSIST_SESSION
                    || persist > CRED_PERSIST_ENTERPRISE)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const user = textIn(CREDENTIAL.USER);
                if (type !== CRED_TYPE_GENERIC && !user)
                {
                    return fail(ERROR_BAD_USERNAME);
                }
                const blobSize = field(CREDENTIAL.BLOB_SIZE);
                const blob = guest.ptr(credential + CREDENTIAL.BLOB);
                /** @type {Credential} */
                const entry = {
                    flags: field(CREDENTIAL.FLAGS), type, target,
                    comment: textIn(CREDENTIAL.COMMENT),
                    // A copy: the vault keeps the secret past the call.
                    blob: blobSize === 0 || blob === 0 ? new Uint8Array(0)
                        : guest.snapshot(blob, blobSize),
                    persist, user,
                    alias: textIn(CREDENTIAL.ALIAS),
                    written: host.now?.() ?? [0, 0],
                };
                const at = find(target, type);
                if (at >= 0)
                {
                    store[at] = entry;
                }
                else
                {
                    store.push(entry);
                }
                host.setLastError(0);
                return 1;
            },
        },

        CredReadA: {
            sig: 'BOOL CredReadA(LPCSTR TargetName, DWORD Type, DWORD Flags, '
                + 'PCREDENTIALA *Credential)',
            /** @param {number[]} args */
            handler: ([targetName, type, flags, out])=>{
                if (!validType(type >>> 0) || wholeAddress(targetName) === 0
                    || wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if ((flags >>> 0) !== 0)
                {
                    return fail(ERROR_INVALID_FLAGS);
                }
                const at = find(guest.cstr(targetName, 0x8000), type >>> 0);
                if (at < 0)
                {
                    return fail(ERROR_NOT_FOUND);
                }
                guest.setPtr(out, handOut(store[at]));
                return 1;
            },
        },

        CredDeleteA: {
            sig: 'BOOL CredDeleteA(LPCSTR TargetName, DWORD Type, DWORD Flags)',
            /** @param {number[]} args */
            handler: ([targetName, type, flags])=>{
                if (!validType(type >>> 0) || wholeAddress(targetName) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if ((flags >>> 0) !== 0)
                {
                    return fail(ERROR_INVALID_FLAGS);
                }
                const at = find(guest.cstr(targetName, 0x8000), type >>> 0);
                if (at < 0)
                {
                    return fail(ERROR_NOT_FOUND);
                }
                store.splice(at, 1);
                return 1;
            },
        },

        /**
         * Every credential, or those whose target the filter names -- a
         * prefix and a star; none is ERROR_NOT_FOUND.
         */
        CredEnumerateA: {
            sig: 'BOOL CredEnumerateA(LPCSTR Filter, DWORD Flags, DWORD *Count, '
                + 'PCREDENTIALA **Credentials)',
            /** @param {number[]} args */
            handler: ([filterName, flags, count, out])=>{
                if (wholeAddress(count) === 0 || wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if ((flags >>> 0) !== 0)
                {
                    return fail(ERROR_INVALID_FLAGS);
                }
                const filter = guest.optionalText(filterName, false, 0x8000);
                const found = store.filter(entry=>filter === null || matches(filter, entry.target));
                if (found.length === 0)
                {
                    return fail(ERROR_NOT_FOUND);
                }
                guest.set32(count, found.length);
                guest.setPtr(out, handOutAll(found));
                return 1;
            },
        },

        /**
         * The domain credentials for the target, its NetBIOS or its DNS
         * server name; the count and list are cleared before the search.
         */
        CredReadDomainCredentialsA: {
            sig: 'BOOL CredReadDomainCredentialsA(PCREDENTIAL_TARGET_INFORMATIONA TargetInfo, '
                + 'DWORD Flags, DWORD *Count, PCREDENTIALA **Credentials)',
            /** @param {number[]} args */
            handler: ([info, flags, count, out])=>{
                if (wholeAddress(info) === 0 || wholeAddress(count) === 0
                    || wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if ((flags >>> 0) !== 0)
                {
                    return fail(ERROR_INVALID_FLAGS);
                }
                guest.set32(count, 0);
                guest.setPtr(out, 0);
                // TargetName, NetbiosServerName, DnsServerName: the first three names.
                const names = [0, 1, 2].map(k=>guest.optionalText(
                    guest.ptr(info + k * width.size), false, 0x8000))
                    .filter(name=>name !== null).map(name=>/** @type {string} */ (name)
                        .toUpperCase());
                const found = store.filter(entry=>entry.type !== CRED_TYPE_GENERIC
                    && names.includes(entry.target.toUpperCase()));
                if (found.length === 0)
                {
                    return fail(ERROR_NOT_FOUND);
                }
                guest.set32(count, found.length);
                guest.setPtr(out, handOutAll(found));
                return 1;
            },
        },

        CredFree: {
            sig: 'VOID CredFree(PVOID Buffer)',
            /** @param {number[]} args */
            handler: ([buffer])=>{
                if (wholeAddress(buffer) !== 0)
                {
                    host.release?.(wholeAddress(buffer));
                }
                return 0;
            },
        },

        /**
         * The session, for every type kept: what a program saves lasts as
         * long as the run does. The first entry, which names no type, is none.
         */
        CredGetSessionTypes: {
            sig: 'BOOL CredGetSessionTypes(DWORD MaximumPersistCount, LPDWORD MaximumPersist)',
            /** @param {number[]} args */
            handler: ([count, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                for (let type = 0; type < (count >>> 0); type++)
                {
                    guest.set32(out + type * 4,
                        validType(type) ? CRED_PERSIST_SESSION : 0);
                }
                return 1;
            },
        },

        /**
         * A certificate is its hash; a user name is its length in bytes and
         * its UTF-16. The text is a block for CredFree.
         */
        CredMarshalCredentialA: {
            sig: 'BOOL CredMarshalCredentialA(CRED_MARSHAL_TYPE, PVOID Credential, '
                + 'LPSTR *MarshaledCredential)',
            /** @param {number[]} args */
            handler: ([kind, credential, out])=>{
                if (wholeAddress(credential) === 0 || wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                let body;
                if ((kind >>> 0) === CertCredential)
                {
                    if (guest.u32(credential) < CERT_INFO_SIZE)
                    {
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    body = encode(guestFields(guest, credential + 4, CERT_HASH_LENGTH));
                }
                else if ((kind >>> 0) === UsernameTargetCredential)
                {
                    const user = guest.ptr(credential);
                    const length = user ? guest.stringByteLength(user, true, 0x8000 * 2) : 0;
                    if (!length)
                    {
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    body = encode(length) + encode(guestFields(guest, user, length));
                }
                else
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const text = ansi(`@@${ALPHABET[kind >>> 0]}${body}`);
                const block = host.allocate(text.length);
                guest.setBytes(block, text);
                guest.setPtr(out, block);
                return 1;
            },
        },

        /**
         * The kind is answered whenever the text names one, even when the
         * rest is not well formed and the call fails.
         */
        CredUnmarshalCredentialA: {
            sig: 'BOOL CredUnmarshalCredentialA(LPCSTR MarshaledCredential, '
                + 'PCRED_MARSHAL_TYPE CredType, PVOID *Credential)',
            /** @param {number[]} args */
            handler: ([marshaled, kindOut, out])=>{
                if (wholeAddress(marshaled) === 0 || wholeAddress(kindOut) === 0
                    || wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const read = unmarshal(guest.cstr(marshaled, 0x8000));
                guest.set32(kindOut, read.kind);
                guest.setPtr(out, 0);
                if (read.cert)
                {
                    const block = host.allocate(CERT_INFO_SIZE);
                    const bytes = new Uint8Array(CERT_INFO_SIZE);
                    bytes[0] = CERT_INFO_SIZE;
                    bytes.set(read.cert, 4);
                    guest.setBytes(block, bytes);
                    guest.setPtr(out, block);
                    return 1;
                }
                if (read.user !== undefined)
                {
                    const name = utf16z(read.user);
                    const block = host.allocate(width.size + name.length);
                    const bytes = new Uint8Array(width.size + name.length);
                    width.set(new DataView(bytes.buffer), 0, block + width.size);
                    bytes.set(name, width.size);
                    guest.setBytes(block, bytes);
                    guest.setPtr(out, block);
                    return 1;
                }
                return fail(ERROR_INVALID_PARAMETER);
            },
        },

        CredIsMarshaledCredentialA: {
            sig: 'BOOL CredIsMarshaledCredentialA(LPCSTR MarshaledCredential)',
            /** @param {number[]} args */
            handler: ([marshaled])=>{
                const read = unmarshal(guest.optionalText(marshaled, false, 0x8000) ?? '');
                return read.cert || read.user !== undefined ? 1 : fail(ERROR_INVALID_PARAMETER);
            },
        },
    };
}
