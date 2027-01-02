/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * crypt32's certificate stores, certificate contexts and chains: what a TLS
 * client that carries its own protocol (and leaves the question "do I trust
 * this server?" to Windows) calls once a handshake has handed it the server's
 * certificates. It puts them in a memory store, asks CertGetCertificateChain
 * for the chain from the server's certificate to a root, and reads the
 * chain's trust status or has CertVerifyCertificateChainPolicy judge it.
 *
 * A context is guest memory the program reads directly -- CERT_CONTEXT with
 * its CERT_INFO, the encoded bytes and every blob CERT_INFO points to, in one
 * LocalAlloc block -- so its layout is wincrypt.h's, field for field. Its
 * reference count and its store are kept here. A chain context is one block
 * too: CERT_CHAIN_CONTEXT, its one simple chain and the elements, each element
 * holding a reference to its certificate's context.
 *
 * The system store ROOT holds the machine's trusted roots (`trustedRoots`, the
 * ones WinVerifyTrust judges by); every other system store starts empty and
 * keeps what a program adds for the rest of the process. A chain is built
 * from the certificate's own store, the additional store the caller names,
 * and ROOT: an issuer is found by name and must have signed the certificate
 * below it. Nothing is fetched (no AIA, no CRL, no OCSP): revocation, when
 * asked, is unknown and offline, as on a machine that cannot reach the
 * certificates' distribution points.
 */

import { writeRecords } from '../../../system/records.js';
import { compareGuestBytes, verifyGuestRange } from '../../../system/port.js';
import { childrenOf, contents as contentsOf, DerError, encoding as encodingOf, expect,
    readBitString, readNode, readOid, TAG } from '../crypto/der.js';
import { createMd5, createSha1, createSha256 } from '../crypto/digest.js';
import { checkSigner, parseSignedData, signedContent, signerCertificate }
    from '../crypto/pkcs7.js';
import { signerInfoBlock } from './signer-info.js';
import { verifySigned } from '../crypto/signature.js';
import { isSelfIssued, isSignedBy, parseCertificate, readGeneralNames, readName,
    rsaKeyFromBits, sameBytes, USAGE, TLS_USAGE } from '../crypto/x509.js';
import { bytesFile, msiSubject, readSubject, subjectOf, withSubjectFile }
    from '../wintrust/subject.js';
import { NO_ROOM, withFile } from '../kernel32/vfs.js';
import { nameToString, NAME_STR } from './names.js';
import { bufferPort } from '../../../system/port.js';
import { struct } from '../../../system/layout.js';
import { fromBase64 } from '../../../system/base64.js';
import { utf16z } from '../common/utf16.js';
import { afterWait, asCaller } from '../after-wait.js';

/** @typedef {import('../crypto/x509.js').Certificate} Certificate */

const ERROR_INVALID_PARAMETER = 87;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const E_INVALIDARG = 0x80070057;
const CRYPT_E_NOT_FOUND = 0x80092004;
const CRYPT_E_EXISTS = 0x80092005;
const CRYPT_E_ASN1_BADTAG = 0x8009310b;
const ERROR_INVALID_HANDLE = 6;
const ERROR_MORE_DATA = 234;
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const NTE_BAD_DATA = 0x80090005;
const NTE_BAD_SIGNATURE = 0x80090006;
const NTE_BAD_ALGID = 0x80090008;
const NTE_NOT_SUPPORTED = 0x80090029;
const CRYPT_E_NO_MATCH = 0x80092009;
const CRYPT_E_NO_KEY_PROPERTY = 0x8009200b;
const CRYPT_E_INVALID_MSG_TYPE = 0x80091004;
const CRYPT_E_INVALID_INDEX = 0x80091008;
const CRYPT_E_NO_TRUSTED_SIGNER = 0x8009202b;
/** CryptMsgGetAndVerifySigner's flags. */
const CMSG_TRUSTED_SIGNER_FLAG = 0x1;
const CMSG_SIGNER_ONLY_FLAG = 0x2;
const CMSG_USE_SIGNER_INDEX_FLAG = 0x4;

/** Context properties, wincrypt.h's CERT_*_PROP_ID. */
export const PROP = Object.freeze({ KEY_PROV_INFO: 2, SHA1_HASH: 3, MD5_HASH: 4,
    FRIENDLY_NAME: 11, ACCESS_STATE: 14, KEY_IDENTIFIER: 20, SHA256_HASH: 107 });
const ACCESS_STATE_SYSTEM_STORE = 0x2;

/** CertGetNameString's types and flag. */
const NAME_TYPE = Object.freeze({ EMAIL: 1, RDN: 2, ATTR: 3, SIMPLE_DISPLAY: 4,
    FRIENDLY_DISPLAY: 5, DNS: 6, URL: 7 });
const CERT_NAME_ISSUER_FLAG = 0x1;

/** CertFindCertificateInStore: a find type is a comparison << 16 | the CERT_INFO field. */
const COMPARE = Object.freeze({ ANY: 0, SHA1_HASH: 1, NAME: 2, MD5_HASH: 4, PUBLIC_KEY: 6,
    NAME_STR_A: 7, NAME_STR_W: 8, ENHKEY_USAGE: 10, SUBJECT_CERT: 11, ISSUER_OF: 12,
    EXISTING: 13, KEY_IDENTIFIER: 15, HAS_PRIVATE_KEY: 21 });
const CERT_INFO_ISSUER_FLAG = 4;
const CERT_FIND_OR_ENHKEY_USAGE_FLAG = 0x10;
const CERT_FIND_EXT_ONLY_ENHKEY_USAGE_FLAG = 0x2;
const CERT_FIND_PROP_ONLY_ENHKEY_USAGE_FLAG = 0x4;

/** CertControlStore's controls. */
const STORE_CTRL = Object.freeze({ RESYNC: 1, NOTIFY_CHANGE: 2, COMMIT: 3, AUTO_RESYNC: 4,
    CANCEL_NOTIFY: 5 });

/** CryptQueryObject's objects, content types and formats (each flag is 1 << its number). */
const QUERY_OBJECT = Object.freeze({ FILE: 1, BLOB: 2 });
const CONTENT = Object.freeze({ CERT: 1, PKCS7_SIGNED: 8, PKCS7_SIGNED_EMBED: 10 });
const FORMAT = Object.freeze({ BINARY: 1, BASE64: 2 });
const PKCS_7_ASN_ENCODING = 0x10000;

/** CryptMsgGetParam's parameters, and the message type a SignedData is. */
const MSG_PARAM = Object.freeze({ TYPE: 1, CONTENT: 2, SIGNER_COUNT: 5, SIGNER_INFO: 6,
    SIGNER_CERT_INFO: 7, CERT_COUNT: 11, CERT: 12 });
const CMSG_SIGNED = 2;

/** CryptVerifyCertificateSignatureEx's subject and issuer kinds. */
const VERIFY_SUBJECT = Object.freeze({ BLOB: 1, CERT: 2 });
const VERIFY_ISSUER = Object.freeze({ PUBKEY: 1, CERT: 2, CHAIN: 3 });

/** Chain engine and message handles, opaque and numbered apart from the stores'. */
const ENGINE_BASE = 0x5c800000;
const MESSAGE_BASE = 0x5c900000;

/** Trust policy errors, wincrypt.h's and winerror.h's numbers. */
const TRUST_E_CERT_SIGNATURE = 0x80096004;
const TRUST_E_BASIC_CONSTRAINTS = 0x80096019;
const CERT_E_EXPIRED = 0x800b0101;
const CERT_E_CRITICAL = 0x800b0105;
const CERT_E_UNTRUSTEDROOT = 0x800b0109;
const CERT_E_CHAINING = 0x800b010a;
const CERT_E_CN_NO_MATCH = 0x800b010f;
const CERT_E_WRONG_USAGE = 0x800b0110;
const CRYPT_E_REVOKED = 0x80092010;
const CRYPT_E_REVOCATION_OFFLINE = 0x80092013;

/** CERT_TRUST_STATUS error bits. */
export const TRUST_ERROR = Object.freeze({
    IS_NOT_TIME_VALID: 0x1,
    IS_REVOKED: 0x4,
    IS_NOT_SIGNATURE_VALID: 0x8,
    IS_NOT_VALID_FOR_USAGE: 0x10,
    IS_UNTRUSTED_ROOT: 0x20,
    REVOCATION_STATUS_UNKNOWN: 0x40,
    IS_CYCLIC: 0x80,
    INVALID_EXTENSION: 0x100,
    INVALID_BASIC_CONSTRAINTS: 0x400,
    IS_OFFLINE_REVOCATION: 0x1000000,
    IS_PARTIAL_CHAIN: 0x10000,
});

/** CERT_TRUST_STATUS information bits. */
export const TRUST_INFO = Object.freeze({
    HAS_NAME_MATCH_ISSUER: 0x4,
    IS_SELF_SIGNED: 0x8,
    HAS_PREFERRED_ISSUER: 0x100,
});

const X509_ASN_ENCODING = 0x1;

/** CertOpenStore's providers, by number (the names map onto these). */
const PROVIDER = Object.freeze({ MEMORY: 2, SYSTEM_A: 9, SYSTEM_W: 10, COLLECTION: 11,
    SYSTEM_REGISTRY_A: 12, SYSTEM_REGISTRY_W: 13 });
const PROVIDER_NAMES = new Map([['memory', PROVIDER.MEMORY], ['system', PROVIDER.SYSTEM_W],
    ['collection', PROVIDER.COLLECTION], ['systemregistry', PROVIDER.SYSTEM_REGISTRY_W]]);
const CERT_STORE_OPEN_EXISTING_FLAG = 0x4000;

/** CertAddCertificateContextToStore's dispositions. */
const ADD = Object.freeze({ NEW: 1, USE_EXISTING: 2, REPLACE_EXISTING: 3, ALWAYS: 4,
    REPLACE_EXISTING_INHERIT_PROPERTIES: 5, NEWER: 6, NEWER_INHERIT_PROPERTIES: 7 });

/** CertGetCertificateChain's revocation flags: any of them asks for a check. */
const REVOCATION_CHECK = Object.freeze({ END_CERT: 0x10000000, CHAIN: 0x20000000,
    CHAIN_EXCLUDE_ROOT: 0x40000000 });

/** Chain policies, passed as a small integer in place of an OID string. */
const POLICY = Object.freeze({ BASE: 1, AUTHENTICODE: 2, AUTHENTICODE_TS: 3, SSL: 4,
    BASIC_CONSTRAINTS: 5 });
/** CERT_CHAIN_POLICY_PARA flags that excuse a fault. */
const POLICY_IGNORE = Object.freeze({ NOT_TIME_VALID: 0x1, WRONG_USAGE: 0x8,
    UNKNOWN_CA: 0x10, ALL_REV_UNKNOWN: 0xf00 });
/** SSL_EXTRA_CERT_CHAIN_POLICY_PARA's fdwChecks (the SECURITY_FLAG_IGNORE_* bits). */
const SSL_IGNORE = Object.freeze({ REVOCATION: 0x80, UNKNOWN_CA: 0x100, WRONG_USAGE: 0x200,
    CN_INVALID: 0x1000, DATE_INVALID: 0x2000 });
const AUTHTYPE_CLIENT = 1;

/**
 * CERT_CONTEXT, CERT_INFO and CERT_EXTENSION as a process of either width
 * lays them out: every pointer, and every blob's, eight bytes and aligned at
 * 64 bits, so that a 64-bit program reading pbCertEncoded at 8 does not read
 * cbCertEncoded and pCertInfo as one pointer.
 *
 * @param {number} pointer  4 or 8.
 */
export function certificateLayout(pointer = 4){
    const p = /** @type {4 | 8} */ (pointer === 8 ? 8 : 4);
    // CRYPT_*_BLOB: a count and a pointer; CRYPT_ALGORITHM_IDENTIFIER: a
    // pointer and a blob; CRYPT_BIT_BLOB: a blob and a count of unused bits.
    const blob = 2 * p;
    const algorithm = p + blob;
    const bits = blob + p;
    const serial = p;
    const signature = serial + blob;
    const issuer = signature + algorithm;
    const notBefore = issuer + blob;
    const subject = notBefore + 16;
    const publicKey = subject + blob;
    const keyBits = publicKey + algorithm;
    const extensionCount = keyBits + 3 * bits;
    return {
        pointer: p,
        context: { size: 5 * p, encoded: p, length: 2 * p, info: 3 * p, store: 4 * p },
        info: { size: extensionCount + 2 * p, serial, signature, issuer, notBefore,
            notAfter: notBefore + 8, subject, publicKey, keyBits, unused: keyBits + blob,
            extensionCount, extensions: extensionCount + p },
        extension: { size: 2 * p + blob, critical: p, value: 2 * p },
        /** CERT_PUBLIC_KEY_INFO, which CERT_INFO holds at `info.publicKey`. */
        publicKey: { parameters: p, bits: algorithm, unused: algorithm + blob },
        /** Where a blob's pointer is, past its count. */
        blobData: p,
    };
}

/** CRYPT_*_BLOB and DATA_BLOB alike. */
const BLOB = struct([['cbData', 'u32'], ['pbData', 'ptr']]);
const CRYPT_KEY_PROV_INFO = struct([['pwszContainerName', 'ptr'], ['pwszProvName', 'ptr'],
    ['dwProvType', 'u32'], ['dwFlags', 'u32'], ['cProvParam', 'u32'], ['rgProvParam', 'ptr'],
    ['dwKeySpec', 'u32']]);
/** SSL_EXTRA_CERT_CHAIN_POLICY_PARA, and a chain's element up to its context. */
const SSL_POLICY = struct([['cbSize', 'u32'], ['dwAuthType', 'u32'], ['fdwChecks', 'u32'],
    ['pwszServerName', 'ptr']]);
const CHAIN_ELEMENT = struct([['cbSize', 'u32'], ['pCertContext', 'ptr']]);
/** CERT_CHAIN_ENGINE_CONFIG up to Windows 7's exclusive root. */
const ENGINE_CONFIG = struct([['cbSize', 'u32'], ['hRestrictedRoot', 'ptr'],
    ['hRestrictedTrust', 'ptr'], ['hRestrictedOther', 'ptr'], ['cAdditionalStore', 'u32'],
    ['rghAdditionalStore', 'ptr'], ['dwFlags', 'u32'], ['dwUrlRetrievalTimeout', 'u32'],
    ['MaximumCachedCertificates', 'u32'], ['CycleDetectionModulus', 'u32'],
    ['hExclusiveRoot', 'ptr']]);
/** CERT_ENHKEY_USAGE: a count and its array of string pointers. */
const ENHKEY_USAGE = struct([['cUsageIdentifier', 'u32'], ['rgpszUsageIdentifier', 'ptr']]);
/** CERT_CHAIN_PARA's least form, and the usage it asks for (CERT_USAGE_MATCH). */
export const CERT_CHAIN_PARA = struct([['cbSize', 'u32'],
    ['RequestedUsage', struct([['dwType', 'u32'], ['Usage', ENHKEY_USAGE]])]]);

/**
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 */
function blobRange(guest, at){
    const blob = BLOB.at(guest.pointerSize);
    const length = guest.u32(at + blob.cbData);
    const data = length ? guest.ptr(at + blob.pbData) : 0;
    if (length)
    {
        verifyGuestRange(guest, data, length);
    }
    return { data, length };
}

/**
 * A file's name as a program hands it, whole up to the 32 767 characters a path may have: a
 * name cut shorter names another file.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 */
export const fileNameAt = (guest, at)=>guest.wstr(at, 32767 * 2);

/**
 * A blob's bytes, a copy the caller keeps; none for a count of 0.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 */
export function blobBytes(guest, at){
    const blob = BLOB.at(guest.pointerSize);
    const size = guest.u32(at + blob.cbData);
    return size === 0 ? new Uint8Array(0) : guest.snapshot(guest.ptr(at + blob.pbData), size);
}

/**
 * A CERT_ENHKEY_USAGE's identifiers, at most `most` of them read.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at @param {number} [most]
 */
export function usagesAt(guest, at, most = 64){
    const usage = ENHKEY_USAGE.at(guest.pointerSize);
    const list = guest.ptr(at + usage.rgpszUsageIdentifier);
    const count = Math.min(guest.u32(at + usage.cUsageIdentifier), most);
    return list === 0 ? [] : Array.from({ length: count },
        (_, i)=>guest.cstr(guest.ptr(list + i * guest.pointerSize), 128));
}
const CHAIN_CONTEXT_SIZE = 56;
const SIMPLE_CHAIN_SIZE = 32;
const CHAIN_ELEMENT_SIZE = 32;
const MAX_CHAIN = 16;
/** Where store handles are numbered from: opaque, never zero, never a pointer a program holds. */
const STORE_BASE = 0x5c000000;

/**
 * @typedef {Object} CertificatesHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest  its pointer size is the
 *           width contexts are laid out at (`certificateLayout`)
 * @property {(code: number) => void} setLastError
 * @property {(bytes: number) => number} localAlloc  LPTR; 0 when it cannot be had.
 * @property {(address: number) => void} localFree
 * @property {() => number} now  The guest's wall clock, ms since 1970 UTC.
 * @property {() => Uint8Array[]} trustedRoots  The machine's root store, as DER.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {import('../kernel32/files.js').FileSystem} [files]  The volume, whose
 *           files CryptQueryObject's CERT_QUERY_OBJECT_FILE reads; absent, no file is found.
 */

/**
 * A block laid out before it is allocated: pieces appended at offsets, and
 * pointer fields that name an offset, made absolute once the base is known.
 */
class Layout {
    /** @param {4 | 8} pointer  the width its pointer fields are written at */
    constructor(pointer){
        this.pointer = pointer;
        /** @type {Uint8Array[]} */
        this.pieces = [];
        this.size = 0;
        /** @type {[number, number][]} field offset, target offset */
        this.pointers = [];
    }

    /**
     * Room for `length` bytes, 8-aligned: a 64-bit structure's pointers
     * fall on their own alignment, and a 32-bit one's are no worse for it.
     *
     * @param {number} length
     */
    reserve(length){
        const at = this.size;
        this.pieces.push(new Uint8Array((length + 7) & ~7));
        this.size += (length + 7) & ~7;
        return at;
    }

    /** @param {Uint8Array} bytes */
    add(bytes){
        const at = this.reserve(bytes.length);
        this.pieces[this.pieces.length - 1].set(bytes);
        return at;
    }

    /** An ASCII string with its terminator. @param {string} text */
    addString(text){
        return this.add(Uint8Array.from([...text, '\0'], ch=>ch.charCodeAt(0)));
    }

    /** @param {number} field @param {number} target */
    point(field, target){
        this.pointers.push([field, target]);
    }

    /**
     * The whole block for `base`, with `values` (offset -> dword) written in
     * and each pointer whole at its width.
     *
     * @param {number} base @param {Map<number, number>} values
     */
    build(base, values){
        const out = new Uint8Array(this.size);
        let at = 0;
        for (const piece of this.pieces)
        {
            out.set(piece, at);
            at += piece.length;
        }
        const port = bufferPort(out, this.pointer);
        for (const [field, value] of values)
        {
            port.set32(field, value);
        }
        for (const [field, target] of this.pointers)
        {
            port.setPtr(field, base + target);
        }
        return out;
    }
}

/**
 * A FILETIME (100 ns since 1601) for milliseconds since 1970, as two dwords.
 *
 * @param {number} ms
 */
const fileTime = ms=>{
    const ticks = (BigInt(Math.round(ms)) + 11644473600000n) * 10000n;
    return [Number(ticks & 0xffffffffn), Number(ticks >> 32n)];
};

/**
 * A string as UTF-16 with its terminator; nothing for null.
 *
 * @param {string | null} text
 */
const wideBytes = text=>(text === null ? new Uint8Array(0) : utf16z(text));

/**
 * Whether `host` is what `pattern` names: case aside, and a wildcard only as
 * the whole leftmost label of a name with at least two labels after it.
 *
 * @param {string} pattern @param {string} host
 */
export function nameMatches(pattern, host){
    const want = host.toLowerCase().replace(/\.$/, '');
    const name = pattern.toLowerCase().replace(/\.$/, '');
    if (name.startsWith('*.'))
    {
        const rest = name.slice(2);
        const dot = want.indexOf('.');
        return rest.includes('.') && dot > 0 && want.slice(dot + 1) === rest;
    }
    return name === want;
}

/** @param {CertificatesHost} host */
export function createCertificateFunctions(host){
    const andThen = afterWait(host);
    const { guest } = host;
    const shape = certificateLayout(guest.pointerSize);
    /** @param {number} code @param {number} [value] */
    const fail = (code, value = 0)=>{
        host.setLastError(code);
        return value;
    };

    /**
     * @typedef {Object} Context
     * @property {Certificate} certificate
     * @property {number} refs
     * @property {number} store  The store handle it belongs to (0 for none).
     * @property {Map<number, any>} [properties]  Its context properties, by id.
     */
    /** @type {Map<number, Context>} */
    const contexts = new Map();

    /**
     * @typedef {Object} Store
     * @property {number} refs
     * @property {number[]} held   Context addresses it holds, a reference each.
     * @property {number[]} [members] A collection's stores.
     * @property {string} [system] The system store it is, by upper-case name.
     */
    /** @type {Map<number, Store>} */
    const stores = new Map();
    /** System stores by name, made once and kept for the process: each open is a handle on it. */
    /** @type {Map<string, Store>} */
    const systemStores = new Map();
    let nextStore = STORE_BASE;

    /** @type {Map<number, { refs: number, elements: number[], errors: number[], error: number }>} */
    const chains = new Map();

    /**
     * A new context for `certificate`, one reference held by the caller.
     *
     * @param {Certificate} certificate @param {number} store
     */
    const makeContext = (certificate, store)=>{
        const layout = new Layout(shape.pointer);
        const { context: C, info: I, extension: E, blobData } = shape;
        const context = layout.reserve(C.size);
        const info = layout.reserve(I.size);
        /** @type {Map<number, number>} */
        const values = new Map();
        const encoded = layout.add(certificate.encoded);
        values.set(context, X509_ASN_ENCODING);
        layout.point(context + C.encoded, encoded);
        values.set(context + C.length, certificate.encoded.length);
        layout.point(context + C.info, info);
        values.set(context + C.store, store);

        /** A CRYPT_*_BLOB at `field`: count, then a pointer (none when empty). */
        const blob = (/** @type {number} */ field, /** @type {Uint8Array} */ bytes)=>{
            values.set(field, bytes.length);
            if (bytes.length > 0)
            {
                layout.point(field + blobData, layout.add(bytes));
            }
        };
        values.set(info, certificate.version - 1);
        // CERT_INFO's serial number is little-endian, the reverse of DER's.
        blob(info + I.serial, Uint8Array.from(certificate.serial).reverse());
        layout.point(info + I.signature, layout.addString(certificate.signatureAlgorithm));
        blob(info + I.signature + shape.pointer, certificate.signatureParameters);
        blob(info + I.issuer, certificate.issuer);
        const [beforeLow, beforeHigh] = fileTime(certificate.notBefore);
        const [afterLow, afterHigh] = fileTime(certificate.notAfter);
        values.set(info + I.notBefore, beforeLow);
        values.set(info + I.notBefore + 4, beforeHigh);
        values.set(info + I.notAfter, afterLow);
        values.set(info + I.notAfter + 4, afterHigh);
        blob(info + I.subject, certificate.subject);
        layout.point(info + I.publicKey, layout.addString(certificate.publicKeyAlgorithm));
        blob(info + I.publicKey + shape.pointer, certificate.publicKeyParameters);
        blob(info + I.keyBits, certificate.publicKeyBits.bits);
        values.set(info + I.unused, certificate.publicKeyBits.unused);
        values.set(info + I.extensionCount, certificate.extensions.length);
        if (certificate.extensions.length > 0)
        {
            const list = layout.reserve(certificate.extensions.length * E.size);
            layout.point(info + I.extensions, list);
            certificate.extensions.forEach((extension, index)=>{
                const at = list + index * E.size;
                layout.point(at, layout.addString(extension.id));
                values.set(at + E.critical, extension.critical ? 1 : 0);
                blob(at + E.value, extension.value);
            });
        }
        const base = host.localAlloc(layout.size);
        if (base === 0)
        {
            return 0;
        }
        guest.setBytes(base, layout.build(base, values));
        contexts.set(base, { certificate, refs: 1, store });
        return base;
    };

    /** @param {number} address */
    const release = address=>{
        const context = contexts.get(address);
        if (!context)
        {
            return false;
        }
        if (--context.refs <= 0)
        {
            contexts.delete(address);
            host.localFree(address);
        }
        return true;
    };

    /** @param {number} address */
    const duplicate = address=>{
        const context = contexts.get(address);
        if (context)
        {
            context.refs++;
        }
        return context ? address : 0;
    };

    /** A new handle on `store`. @param {Store} store */
    const handleOf = store=>{
        const handle = nextStore;
        nextStore += 4;
        stores.set(handle, store);
        return handle;
    };

    /** The ROOT store, filled from the machine's roots the first time it is opened. */
    const systemStore = (/** @type {string} */ name)=>{
        const key = name.toUpperCase();
        let store = systemStores.get(key);
        if (!store)
        {
            store = { refs: 1, held: [], system: key };
            systemStores.set(key, store);
            if (key === 'ROOT')
            {
                const handle = handleOf(store);
                for (const der of host.trustedRoots())
                {
                    try
                    {
                        const address = makeContext(parseCertificate(der), handle);
                        if (address !== 0)
                        {
                            store.held.push(address);
                        }
                    }
                    catch (e){
                        if (!(e instanceof DerError))
                        {
                            throw e;
                        }
                        host.divergence?.('CertOpenStore',
                            'a configured root is not a certificate');
                    }
                }
                return handle;
            }
        }
        return handleOf(store);
    };

    /**
     * Every context a store holds, a collection's members' included.
     *
     * @param {number} handle @param {Set<Store>} [seen]
     * @returns {number[]}
     */
    const membersOf = (handle, seen = new Set())=>{
        const store = stores.get(handle);
        if (!store || seen.has(store))
        {
            return [];
        }
        seen.add(store);
        return [...store.held, ...(store.members ?? []).flatMap(member=>membersOf(member, seen))];
    };

    /**
     * The trust anchors: the ROOT store's contexts, or those of the store an
     * engine trusts instead.
     *
     * @param {number} [exclusive]  That store's handle.
     */
    const anchors = exclusive=>{
        const handle = exclusive || systemStore('ROOT');
        const out = membersOf(handle).flatMap(address=>{
            const certificate = contexts.get(address)?.certificate;
            return certificate ? [{ address, certificate }] : [];
        });
        if (!exclusive)
        {
            closeStore(handle);
        }
        return out;
    };

    /** @param {number} handle */
    const closeStore = handle=>{
        const store = stores.get(handle);
        if (!store)
        {
            return false;
        }
        stores.delete(handle);
        if (--store.refs <= 0 && !store.system)
        {
            for (const address of store.held.splice(0))
            {
                release(address);
            }
        }
        return true;
    };

    /**
     * Builds the chain from `leaf`: its issuer by name from the anchors and
     * the pool, one that signed it preferred; a trusted anchor ends it.
     *
     * @param {number} leafAddress
     * @param {number[]} pool  Context addresses to find issuers among.
     * @param {number} time
     * @param {{ and: boolean, usages: string[] }} usage
     * @param {number} flags
     * @param {number} [exclusiveRoot]  An engine's own root store.
     */
    const buildChain = (leafAddress, pool, time, usage, flags, exclusiveRoot)=>{
        const roots = anchors(exclusiveRoot);
        /** @param {Certificate} certificate */
        const trusted = certificate=>roots.some(root=>
            sameBytes(root.certificate.encoded, certificate.encoded));
        /** @type {{ address: number, certificate: Certificate, error: number, info: number }[]} */
        const elements = [];
        const leaf = /** @type {Context} */ (contexts.get(leafAddress)).certificate;
        elements.push({ address: leafAddress, certificate: leaf, error: 0, info: 0 });
        let chainError = 0;
        for (let current = elements[0]; ;)
        {
            if (trusted(current.certificate))
            {
                if (isSelfIssued(current.certificate))
                {
                    current.info |= TRUST_INFO.IS_SELF_SIGNED;
                }
                break;
            }
            if (isSelfIssued(current.certificate))
            {
                current.info |= TRUST_INFO.IS_SELF_SIGNED;
                if (!isSignedBy(current.certificate, current.certificate.publicKey))
                {
                    current.error |= TRUST_ERROR.IS_NOT_SIGNATURE_VALID;
                }
                current.error |= TRUST_ERROR.IS_UNTRUSTED_ROOT;
                break;
            }
            if (elements.length >= MAX_CHAIN)
            {
                chainError |= TRUST_ERROR.IS_PARTIAL_CHAIN;
                break;
            }
            /** @type {{ address: number, certificate: Certificate }[]} */
            const candidates = [...roots];
            for (const address of pool)
            {
                const certificate = contexts.get(address)?.certificate;
                if (certificate)
                {
                    candidates.push({ address, certificate });
                }
            }
            const named = candidates.filter(candidate=>sameBytes(candidate.certificate.subject,
                current.certificate.issuer) && !elements.some(element=>
                sameBytes(element.certificate.encoded, candidate.certificate.encoded)));
            if (named.length === 0)
            {
                chainError |= TRUST_ERROR.IS_PARTIAL_CHAIN;
                break;
            }
            // A trusted anchor that signed it first, then any issuer that signed it.
            const signer = named.filter(candidate=>trusted(candidate.certificate))
                .concat(named.filter(candidate=>!trusted(candidate.certificate)))
                .find(candidate=>isSignedBy(current.certificate, candidate.certificate.publicKey));
            const issuer = signer ?? named[0];
            current.info |= TRUST_INFO.HAS_NAME_MATCH_ISSUER | TRUST_INFO.HAS_PREFERRED_ISSUER;
            if (!signer)
            {
                current.error |= TRUST_ERROR.IS_NOT_SIGNATURE_VALID;
            }
            const address = duplicate(issuer.address);
            const next = { address, certificate: issuer.certificate, error: 0, info: 0 };
            if (issuer.certificate.basicConstraints !== null
                && !issuer.certificate.basicConstraints.ca)
            {
                next.error |= TRUST_ERROR.INVALID_BASIC_CONSTRAINTS;
            }
            elements.push(next);
            current = next;
        }
        for (const element of elements)
        {
            const certificate = element.certificate;
            if (time < certificate.notBefore || time > certificate.notAfter)
            {
                element.error |= TRUST_ERROR.IS_NOT_TIME_VALID;
            }
            if (certificate.unknownCritical.length > 0)
            {
                element.error |= TRUST_ERROR.INVALID_EXTENSION;
            }
        }
        if (usage.usages.length > 0)
        {
            // Every certificate that restricts its usage must allow what was
            // asked: all of it (AND) or some of it (OR).
            for (const element of elements)
            {
                const allowed = element.certificate.extendedKeyUsage;
                if (allowed === null || allowed.includes(USAGE.ANY))
                {
                    continue;
                }
                const ok = usage.and ? usage.usages.every(one=>allowed.includes(one))
                    : usage.usages.some(one=>allowed.includes(one));
                if (!ok)
                {
                    element.error |= TRUST_ERROR.IS_NOT_VALID_FOR_USAGE;
                }
            }
        }
        const revocation = flags & (REVOCATION_CHECK.END_CERT | REVOCATION_CHECK.CHAIN
            | REVOCATION_CHECK.CHAIN_EXCLUDE_ROOT);
        if (revocation !== 0)
        {
            const last = elements.length - 1;
            elements.forEach((element, index)=>{
                const checked = revocation & REVOCATION_CHECK.CHAIN ? true
                    : revocation & REVOCATION_CHECK.CHAIN_EXCLUDE_ROOT ? index < last
                        : index === 0;
                if (checked && !(element.info & TRUST_INFO.IS_SELF_SIGNED))
                {
                    element.error |= TRUST_ERROR.REVOCATION_STATUS_UNKNOWN
                        | TRUST_ERROR.IS_OFFLINE_REVOCATION;
                }
            });
        }
        return { elements, chainError };
    };

    /**
     * Lays out and allocates a chain context for `elements`.
     *
     * @param {{ address: number, error: number, info: number }[]} elements
     * @param {number} chainError @param {number} flags
     */
    const makeChainContext = (elements, chainError, flags)=>{
        // Laid out as a 32-bit process has it, at either width.
        const layout = new Layout(4);
        /** @type {Map<number, number>} */
        const values = new Map();
        const context = layout.reserve(CHAIN_CONTEXT_SIZE);
        const chainList = layout.reserve(4);
        const simple = layout.reserve(SIMPLE_CHAIN_SIZE);
        const elementList = layout.reserve(elements.length * 4);
        const error = elements.reduce((all, element)=>all | element.error, chainError);
        const info = elements.reduce((all, element)=>all | element.info, 0)
            & ~TRUST_INFO.IS_SELF_SIGNED & ~TRUST_INFO.HAS_NAME_MATCH_ISSUER;
        values.set(context, CHAIN_CONTEXT_SIZE);
        values.set(context + 4, error);
        values.set(context + 8, info);
        values.set(context + 12, 1);
        layout.point(context + 16, chainList);
        values.set(context + 36, flags);
        layout.point(chainList, simple);
        values.set(simple, SIMPLE_CHAIN_SIZE);
        values.set(simple + 4, error);
        values.set(simple + 8, info);
        values.set(simple + 12, elements.length);
        layout.point(simple + 16, elementList);
        elements.forEach((element, index)=>{
            const at = layout.reserve(CHAIN_ELEMENT_SIZE);
            layout.point(elementList + index * 4, at);
            values.set(at, CHAIN_ELEMENT_SIZE);
            values.set(at + 4, element.address);
            values.set(at + 8, element.error);
            values.set(at + 12, element.info);
        });
        const base = host.localAlloc(layout.size);
        if (base === 0)
        {
            return 0;
        }
        guest.setBytes(base, layout.build(base, values));
        chains.set(base, { refs: 1, elements: elements.map(element=>element.address),
            errors: elements.map(element=>element.error), error });
        return base;
    };

    /** A store's handle as given, or null. @param {number} handle */
    const storeOf = handle=>stores.get(handle) ?? null;

    /**
     * The store name `pvPara` points to, in the width the provider says.
     *
     * @param {number} provider @param {number} pointer
     */
    const storeName = (provider, pointer)=>{
        const wide = provider !== PROVIDER.SYSTEM_A && provider !== PROVIDER.SYSTEM_REGISTRY_A;
        return pointer === 0 ? '' : guest.text(pointer, wide, wide ? 260 * 2 : 260);
    };

    /** CertOpenStore's work, the provider already a number. */
    /** @param {number} provider @param {number} flags @param {number} parameter */
    const openStore = (provider, flags, parameter)=>{
        switch (provider)
        {
            case PROVIDER.MEMORY:
                return handleOf({ refs: 1, held: [] });
            case PROVIDER.COLLECTION:
                return handleOf({ refs: 1, held: [], members: [] });
            case PROVIDER.SYSTEM_A:
            case PROVIDER.SYSTEM_W:
            case PROVIDER.SYSTEM_REGISTRY_A:
            case PROVIDER.SYSTEM_REGISTRY_W: {
                const name = storeName(provider, parameter);
                if (name === '')
                {
                    return fail(E_INVALIDARG);
                }
                if ((flags & CERT_STORE_OPEN_EXISTING_FLAG) !== 0
                    && !['ROOT', 'MY', 'CA', 'TRUST', 'DISALLOWED', 'TRUSTEDPUBLISHER',
                        'AUTHROOT', 'TRUSTEDPEOPLE'].includes(name.toUpperCase())
                    && !systemStores.has(name.toUpperCase()))
                {
                    return fail(ERROR_FILE_NOT_FOUND);
                }
                return systemStore(name);
            }
            default:
                host.divergence?.('CertOpenStore', `store provider ${provider} is not provided`);
                return fail(ERROR_FILE_NOT_FOUND);
        }
    };

    /**
     * Adds `address`'s certificate to `handle`'s store under `disposition`,
     * writing the store's context to `out` when asked.
     *
     * @param {number} handle @param {Certificate} certificate
     * @param {number} disposition @param {number} out
     */
    const addToStore = (handle, certificate, disposition, out)=>{
        const store = storeOf(handle);
        if (!store)
        {
            return fail(ERROR_INVALID_HANDLE);
        }
        const existing = store.held.find(address=>sameBytes(
            /** @type {Context} */ (contexts.get(address)).certificate.encoded,
            certificate.encoded));
        /** @type {number} */
        let result;
        switch (disposition)
        {
            case ADD.NEW:
                if (existing !== undefined)
                {
                    return fail(CRYPT_E_EXISTS);
                }
                result = 0;
                break;
            case ADD.USE_EXISTING:
            case ADD.NEWER:
            case ADD.NEWER_INHERIT_PROPERTIES:
                result = existing ?? 0;
                break;
            case ADD.REPLACE_EXISTING:
            case ADD.REPLACE_EXISTING_INHERIT_PROPERTIES:
                if (existing !== undefined)
                {
                    store.held.splice(store.held.indexOf(existing), 1);
                    release(existing);
                }
                result = 0;
                break;
            case ADD.ALWAYS:
                result = 0;
                break;
            default:
                return fail(E_INVALIDARG);
        }
        if (result === 0)
        {
            result = makeContext(certificate, handle);
            if (result === 0)
            {
                return fail(ERROR_NOT_ENOUGH_MEMORY);
            }
            store.held.push(result);
        }
        if (out !== 0)
        {
            guest.setPtr(out, duplicate(result));
        }
        return 1;
    };

    /** @param {number} encodingType @param {number} pointer @param {number} length */
    const readCertificate = (encodingType, pointer, length)=>{
        if ((encodingType & X509_ASN_ENCODING) === 0 && encodingType !== 0)
        {
            return null;
        }
        try
        {
            // A copy: the certificate parsed keeps slices of its encoding.
            return parseCertificate(guest.snapshot(pointer, length));
        }
        catch (e){
            if (!(e instanceof DerError))
            {
                throw e;
            }
            return null;
        }
    };

    /** Chain engines, by handle: their extra stores and the root store they trust. */
    /** @type {Map<number, { additional: number[], exclusiveRoot: number }>} */
    const engines = new Map();
    let nextEngine = ENGINE_BASE;

    /** Messages CryptQueryObject opened, by handle. */
    /** @type {Map<number, import('../crypto/pkcs7.js').SignedData & { der: Uint8Array }>} */
    const messages = new Map();
    let nextMessage = MESSAGE_BASE;

    /** A context's certificate, or null. @param {number} address */
    const certificateAt = address=>contexts.get(address)?.certificate ?? null;

    /** @param {number} address @returns {Map<number, any>} */
    const propertiesOf = address=>{
        const context = /** @type {Context} */ (contexts.get(address));
        context.properties ??= new Map();
        return context.properties;
    };

    /** @param {Uint8Array} bytes @param {() => import('../crypto/digest.js').Digest} make */
    const hashOf = (bytes, make)=>{
        const digest = make();
        digest.update(bytes);
        return digest.digest();
    };

    /**
     * A property's bytes as the getter hands them out, laid at `at` (the
     * key provider record holds pointers into itself); null when the
     * context has none.
     *
     * @param {number} address @param {number} id @param {number} at
     * @returns {Uint8Array | null}
     */
    const propertyBytes = (address, id, at)=>{
        const certificate = /** @type {Certificate} */ (certificateAt(address));
        const kept = propertiesOf(address).get(id);
        if (kept instanceof Uint8Array)
        {
            return kept;
        }
        if (id === PROP.KEY_PROV_INFO && kept)
        {
            // CRYPT_KEY_PROV_INFO: container, provider, type, flags, no
            // parameters, key spec; the two names behind it.
            const container = wideBytes(kept.container);
            const provider = wideBytes(kept.provider);
            const info = CRYPT_KEY_PROV_INFO.at(guest.pointerSize);
            const out = new Uint8Array(info.SIZE + container.length + provider.length);
            const view = bufferPort(out, guest.pointerSize);
            view.setPtr(info.pwszContainerName, kept.container === null ? 0 : at + info.SIZE);
            view.setPtr(info.pwszProvName, kept.provider === null ? 0
                : at + info.SIZE + container.length);
            view.set32(info.dwProvType, kept.type);
            view.set32(info.dwFlags, kept.flags);
            view.set32(info.dwKeySpec, kept.keySpec);
            out.set(container, info.SIZE);
            out.set(provider, info.SIZE + container.length);
            return out;
        }
        switch (id)
        {
            case PROP.SHA1_HASH: return hashOf(certificate.encoded, createSha1);
            case PROP.MD5_HASH: return hashOf(certificate.encoded, createMd5);
            case PROP.SHA256_HASH: return hashOf(certificate.encoded, createSha256);
            case PROP.KEY_IDENTIFIER: {
                // The subject key identifier's value where the certificate has
                // one, the SHA-1 of the key's bits otherwise (RFC 5280's method 1).
                const extension = certificate.extensions.find(one=>one.id === '2.5.29.14');
                if (extension)
                {
                    try
                    {
                        return contentsOf(readNode(extension.value)).slice();
                    }
                    catch (e){
                        if (!(e instanceof DerError))
                        {
                            throw e;
                        }
                    }
                }
                return hashOf(certificate.publicKeyBits.bits, createSha1);
            }
            case PROP.ACCESS_STATE: {
                // Writable for a store a program made; a system store's
                // certificates are the machine's.
                const store = stores.get(/** @type {Context} */ (contexts.get(address)).store);
                return Uint8Array.of(store?.system ? ACCESS_STATE_SYSTEM_STORE : 0, 0, 0, 0);
            }
            default:
                return null;
        }
    };

    /**
     * The name a CertGetNameString type asks for, or '' when there is none.
     *
     * @param {number} address @param {number} type @param {number} flags @param {number} para
     */
    const nameOf = (address, type, flags, para)=>{
        const certificate = /** @type {Certificate} */ (certificateAt(address));
        const issuer = (flags & CERT_NAME_ISSUER_FLAG) !== 0;
        const encoded = issuer ? certificate.issuer : certificate.subject;
        /** @type {import('../crypto/x509.js').NameAttribute[]} */
        let attributes = [];
        try
        {
            attributes = readName(encoded).flat();
        }
        catch (e){
            if (!(e instanceof DerError))
            {
                throw e;
            }
        }
        const alternative = certificate.extensions.find(one=>one.id
            === (issuer ? '2.5.29.18' : '2.5.29.17'));
        /** @type {import('../crypto/x509.js').GeneralName[]} */
        let alternatives = [];
        try
        {
            alternatives = alternative ? readGeneralNames(alternative.value) : [];
        }
        catch (e){
            if (!(e instanceof DerError))
            {
                throw e;
            }
        }
        /** @param {number} choice */
        const altText = choice=>{
            const found = alternatives.find(one=>one.choice === choice);
            return found ? String.fromCharCode(...found.raw) : null;
        };
        /** @param {string} oid */
        const attribute = oid=>attributes.find(one=>one.oid === oid)?.value ?? null;
        const EMAIL = '1.2.840.113549.1.9.1';
        switch (type)
        {
            case NAME_TYPE.EMAIL:
                return altText(1) ?? attribute(EMAIL) ?? '';
            case NAME_TYPE.RDN:
                return nameToString(encoded, para === 0 ? NAME_STR.X500 : guest.u32(para));
            case NAME_TYPE.ATTR:
                return attribute(para === 0 ? '2.5.4.3' : guest.cstr(para, 128)) ?? '';
            case NAME_TYPE.FRIENDLY_DISPLAY: {
                const friendly = propertiesOf(address).get(PROP.FRIENDLY_NAME);
                if (friendly instanceof Uint8Array && friendly.length >= 2)
                {
                    let text = '';
                    for (let i = 0; i + 1 < friendly.length; i += 2)
                    {
                        const code = friendly[i] | (friendly[i + 1] << 8);
                        if (code === 0)
                        {
                            break;
                        }
                        text += String.fromCharCode(code);
                    }
                    return text;
                }
            }
            // falls through: no friendly name is the simple display name
            case NAME_TYPE.SIMPLE_DISPLAY:
                return attribute('2.5.4.3') ?? attribute('2.5.4.11') ?? attribute('2.5.4.10')
                    ?? attribute(EMAIL) ?? altText(1) ?? attributes[0]?.value ?? '';
            case NAME_TYPE.DNS:
                return altText(2) ?? attribute('2.5.4.3') ?? '';
            case NAME_TYPE.URL:
                return altText(6) ?? '';
            default:
                return '';
        }
    };

    /**
     * CertFindCertificateInStore's test for one certificate, or null for a
     * find type not provided.
     *
     * @param {number} type @param {number} para @param {number} flags
     * @returns {((address: number) => boolean) | null}
     */
    const matcherFor = (type, para, flags)=>{
        const compare = type >>> 16;
        const which = type & 0xffff;
        /** @param {Certificate} certificate */
        const nameOfInfo = certificate=>(which === CERT_INFO_ISSUER_FLAG
            ? certificate.issuer : certificate.subject);
        /** @param {number} at */
        const blob = at=>blobBytes(guest, at);
        switch (compare)
        {
            case COMPARE.ANY:
                return ()=>true;
            case COMPARE.SHA1_HASH:
            case COMPARE.MD5_HASH:
            case COMPARE.KEY_IDENTIFIER: {
                const wanted = blob(para);
                const id = compare === COMPARE.SHA1_HASH ? PROP.SHA1_HASH
                    : compare === COMPARE.MD5_HASH ? PROP.MD5_HASH : PROP.KEY_IDENTIFIER;
                return address=>{
                    const bytes = propertyBytes(address, id, 0);
                    return bytes !== null && sameBytes(bytes, wanted);
                };
            }
            case COMPARE.NAME: {
                const wanted = blob(para);
                return address=>sameBytes(nameOfInfo(
                    /** @type {Certificate} */ (certificateAt(address))), wanted);
            }
            case COMPARE.NAME_STR_A:
            case COMPARE.NAME_STR_W: {
                const wanted = (compare === COMPARE.NAME_STR_W
                    ? guest.wstr(para, 1024 * 2) : guest.cstr(para, 1024))
                    .toLowerCase();
                return address=>{
                    try
                    {
                        return readName(nameOfInfo(/** @type {Certificate} */ (
                            certificateAt(address)))).flat()
                            .some(attribute=>attribute.value.toLowerCase().includes(wanted));
                    }
                    catch (e){
                        if (!(e instanceof DerError))
                        {
                            throw e;
                        }
                        return false;
                    }
                };
            }
            case COMPARE.EXISTING: {
                const existing = certificateAt(para);
                return address=>existing !== null && sameBytes(
                    /** @type {Certificate} */ (certificateAt(address)).encoded, existing.encoded);
            }
            case COMPARE.ISSUER_OF: {
                const subject = certificateAt(para);
                return address=>{
                    const candidate = /** @type {Certificate} */ (certificateAt(address));
                    return subject !== null && sameBytes(candidate.subject, subject.issuer)
                        && isSignedBy(subject, candidate.publicKey);
                };
            }
            case COMPARE.SUBJECT_CERT: {
                // A CERT_INFO naming the certificate by issuer and serial number.
                const issuer = blob(para + shape.info.issuer);
                const serial = blob(para + shape.info.serial).reverse();
                return address=>{
                    const candidate = /** @type {Certificate} */ (certificateAt(address));
                    return sameBytes(candidate.issuer, issuer)
                        && sameBytes(candidate.serial, serial);
                };
            }
            case COMPARE.PUBLIC_KEY: {
                const bits = blob(para + shape.publicKey.bits);
                return address=>sameBytes(
                    /** @type {Certificate} */ (certificateAt(address)).publicKeyBits.bits, bits);
            }
            case COMPARE.ENHKEY_USAGE: {
                const usages = para === 0 ? [] : usagesAt(guest, para);
                return address=>{
                    const allowed = /** @type {Certificate} */ (certificateAt(address))
                        .extendedKeyUsage;
                    if (allowed === null)
                    {
                        // No extension is valid for every usage, unless only
                        // the extension's say is asked for.
                        return (flags & CERT_FIND_EXT_ONLY_ENHKEY_USAGE_FLAG) === 0;
                    }
                    return (flags & CERT_FIND_OR_ENHKEY_USAGE_FLAG) !== 0
                        ? usages.some(one=>allowed.includes(one))
                        : usages.every(one=>allowed.includes(one));
                };
            }
            case COMPARE.HAS_PRIVATE_KEY:
                return address=>propertiesOf(address).has(PROP.KEY_PROV_INFO);
            default:
                return null;
        }
    };

    /**
     * Lays out a CERT_ENHKEY_USAGE: the count, the array inline after it, the
     * strings after that, its pointers made absolute for `at`.
     *
     * @param {string[]} usages @param {number} at
     */
    const enhancedKeyUsage = (usages, at)=>{
        const strings = usages.map(usage=>Uint8Array.from([...usage, '\0'],
            ch=>ch.charCodeAt(0)));
        const head = 8 + usages.length * 4;
        const out = new Uint8Array(head + strings.reduce((total, one)=>total + one.length, 0));
        const view = new DataView(out.buffer);
        view.setUint32(0, usages.length, true);
        view.setUint32(4, usages.length === 0 ? 0 : at + 8, true);
        let offset = head;
        strings.forEach((one, index)=>{
            view.setUint32(8 + index * 4, at + offset, true);
            out.set(one, offset);
            offset += one.length;
        });
        return out;
    };

    /**
     * Writes `bytes` under the size protocol: no buffer asks the size, a
     * buffer too small is ERROR_MORE_DATA with the size written.
     *
     * @param {Uint8Array | ((at: number) => Uint8Array)} bytes @param {number} out
     * @param {number} size
     */
    const answer = (bytes, out, size)=>{
        const length = (typeof bytes === 'function' ? bytes(0) : bytes).length;
        if (out === 0)
        {
            guest.set32(size, length);
            return 1;
        }
        if (guest.u32(size) < length)
        {
            guest.set32(size, length);
            return fail(ERROR_MORE_DATA);
        }
        guest.setBytes(out, typeof bytes === 'function' ? bytes(out) : bytes);
        guest.set32(size, length);
        return 1;
    };

    /**
     * A signed structure's parts -- to-be-signed, algorithm, signature -- or
     * null when the bytes are not one.
     *
     * @param {Uint8Array} bytes
     */
    const signedParts = bytes=>{
        try
        {
            const [tbs, algorithm, signature] = childrenOf(expect(readNode(bytes), TAG.SEQUENCE,
                'a signed structure'));
            return { tbs: encodingOf(tbs), algorithm: readOid(childrenOf(algorithm)[0]),
                signature: readBitString(signature).bits };
        }
        catch (e){
            if (e instanceof DerError)
            {
                return null;
            }
            throw e;
        }
    };

    /**
     * What a CryptQueryObject object holds, as one of the content types it
     * names: a certificate (DER or PEM), a PKCS #7 SignedData, or the one a
     * signed PE image carries.
     *
     * @param {Uint8Array} bytes @param {number} wanted  The content type flags allowed.
     * @param {number} formats  The format flags allowed.
     * @param {import('../wintrust/subject.js').Subject | null} [subject]  the file as a
     *     signature's subject, read beforehand where reading it waits
     */
    const queryContent = (bytes, wanted, formats, subject = readSubject(bytes))=>{
        /** @type {{ der: Uint8Array, format: number }[]} */
        const forms = [];
        if ((formats & (1 << FORMAT.BINARY)) !== 0)
        {
            forms.push({ der: bytes, format: FORMAT.BINARY });
        }
        if ((formats & (1 << FORMAT.BASE64)) !== 0)
        {
            // A chunk at a time: a megabyte spread into one call's arguments
            // overflows the stack.
            let text = '';
            for (let at = 0; at < Math.min(bytes.length, 0x100000); at += 0x8000)
            {
                text += String.fromCharCode(...bytes.subarray(at, Math.min(at + 0x8000, 0x100000)));
            }
            const pem = /-----BEGIN [^-]+-----([\s\S]*?)-----END/.exec(text);
            try
            {
                const body = (pem ? pem[1] : text).replace(/\s/g, '');
                if (/^[A-Za-z0-9+/]+={0,2}$/.test(body))
                {
                    forms.push({ der: fromBase64(body),
                        format: FORMAT.BASE64 });
                }
            }
            catch {
                // not base64
            }
        }
        for (const { der, format } of forms)
        {
            if ((wanted & (1 << CONTENT.CERT)) !== 0)
            {
                try
                {
                    return { type: CONTENT.CERT, format, certificate: parseCertificate(der) };
                }
                catch (e){
                    if (!(e instanceof DerError))
                    {
                        throw e;
                    }
                }
            }
            if ((wanted & (1 << CONTENT.PKCS7_SIGNED)) !== 0)
            {
                try
                {
                    return { type: CONTENT.PKCS7_SIGNED, format, message: der,
                        signed: parseSignedData(der) };
                }
                catch (e){
                    if (!(e instanceof DerError))
                    {
                        throw e;
                    }
                }
            }
        }
        if ((wanted & (1 << CONTENT.PKCS7_SIGNED_EMBED)) !== 0
            && (formats & (1 << FORMAT.BINARY)) !== 0)
        {
            if (subject?.signature)
            {
                try
                {
                    return { type: CONTENT.PKCS7_SIGNED_EMBED, format: FORMAT.BINARY,
                        message: subject.signature, signed: parseSignedData(subject.signature) };
                }
                catch (e){
                    if (!(e instanceof DerError))
                    {
                        throw e;
                    }
                }
            }
        }
        return null;
    };

    /**
     * CryptQueryObject's file, read as Windows reads one: a signature where its
     * subject says (`withSubjectFile`), else only as far as a certificate or
     * message in it reaches (`queryContent`).
     *
     * @param {string} path @param {number} wanted @param {number} formats
     * @param {(found: ReturnType<typeof queryContent>) => number} finish
     * @returns {Promise<number>}
     */
    const queryFile = async(path, wanted, formats, finish)=>{
        const files = host.files;
        const as = asCaller(host);
        const opened = files ? await withSubjectFile(files, path, async file=>(file && {
            size: file.size,
            head: file.size === 0 ? -1 : (await file.read(0, 1))[0],
            subject: (wanted & (1 << CONTENT.PKCS7_SIGNED_EMBED)) === 0 ? null
                : await subjectOf(file) ?? await msiSubject(file),
        })) : null;
        if (!files || !opened)
        {
            return as(()=>fail(ERROR_FILE_NOT_FOUND));
        }
        const length = opened.head === 0x30 ? opened.size : Math.min(opened.size, 0x100000);
        const queried = await withFile(files, { heap: { allocate: host.localAlloc,
            free: host.localFree }, guest }, path,
        bytes=>as(()=>finish(queryContent(bytes, wanted, formats, opened.subject))), length);
        return as(()=>(queried === null ? fail(ERROR_FILE_NOT_FOUND)
            : queried === NO_ROOM ? fail(ERROR_NOT_ENOUGH_MEMORY) : queried));
    };

    /** @param {string} sig @param {boolean} wide */
    const getNameString = (sig, wide)=>({
        sig,
        handler: (/** @type {number[]} */ [address, type, flags, para, out, count])=>{
            if (!contexts.has(address))
            {
                return fail(E_INVALIDARG);
            }
            const text = nameOf(address, type >>> 0, flags >>> 0, para);
            if (!out || (count >>> 0) === 0)
            {
                return text.length + 1;
            }
            return guest.setText(out, text, wide, count >>> 0) + 1;
        },
    });

    /** @param {number} address */
    const freeChain = address=>{
        const chain = chains.get(address);
        if (chain && --chain.refs <= 0)
        {
            chains.delete(address);
            chain.elements.forEach(release);
            host.localFree(address);
        }
    };

    return {
        /** The provider is a number below 0x10000 or an ASCII name. */
        CertOpenStore: {
            sig: 'HCERTSTORE CertOpenStore(LPCSTR lpszStoreProvider, DWORD dwEncodingType, '
                + 'HCRYPTPROV_LEGACY hCryptProv, DWORD dwFlags, const void *pvPara)',
            handler: (/** @type {number[]} */ [provider, , , flags, parameter])=>{
                const which = provider < 0x10000 ? provider
                    : PROVIDER_NAMES.get(guest.cstr(provider,
                        64).toLowerCase()) ?? -1;
                return openStore(which, flags >>> 0, parameter);
            },
        },

        CertOpenSystemStoreA: {
            sig: 'HCERTSTORE CertOpenSystemStoreA(HCRYPTPROV_LEGACY hProv, '
                + 'LPCSTR szSubsystemProtocol)',
            handler: (/** @type {number[]} */ [, name])=>
                openStore(PROVIDER.SYSTEM_A, 0, name),
        },

        CertOpenSystemStoreW: {
            sig: 'HCERTSTORE CertOpenSystemStoreW(HCRYPTPROV_LEGACY hProv, '
                + 'LPCWSTR szSubsystemProtocol)',
            handler: (/** @type {number[]} */ [, name])=>
                openStore(PROVIDER.SYSTEM_W, 0, name),
        },

        CertDuplicateStore: {
            sig: 'HCERTSTORE CertDuplicateStore(HCERTSTORE hCertStore)',
            handler: (/** @type {number[]} */ [handle])=>{
                const store = storeOf(handle);
                if (!store)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                store.refs++;
                return handleOf(store);
            },
        },

        /** A NULL store is TRUE, as Windows has it. */
        CertCloseStore: {
            sig: 'BOOL CertCloseStore(HCERTSTORE hCertStore, DWORD dwFlags)',
            handler: (/** @type {number[]} */ [handle])=>
                (!handle || closeStore(handle) ? 1 : fail(ERROR_INVALID_HANDLE)),
        },

        CertAddStoreToCollection: {
            sig: 'BOOL CertAddStoreToCollection(HCERTSTORE hCollectionStore, '
                + 'HCERTSTORE hSiblingStore, DWORD, DWORD)',
            handler: (/** @type {number[]} */ [collection, sibling])=>{
                const store = storeOf(collection);
                const member = storeOf(sibling);
                if (!store?.members || !member)
                {
                    return fail(E_INVALIDARG);
                }
                member.refs++;
                store.members.push(handleOf(member));
                return 1;
            },
        },

        CertCreateCertificateContext: {
            sig: 'PCCERT_CONTEXT CertCreateCertificateContext(DWORD dwCertEncodingType, '
                + 'const BYTE *pbCertEncoded, DWORD cbCertEncoded)',
            handler: (/** @type {number[]} */ [encodingType, pointer, length])=>{
                if (!pointer)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const certificate = readCertificate(encodingType >>> 0, pointer,
                    length >>> 0);
                if (!certificate)
                {
                    return fail(CRYPT_E_ASN1_BADTAG);
                }
                return makeContext(certificate, 0) || fail(ERROR_NOT_ENOUGH_MEMORY);
            },
        },

        CertDuplicateCertificateContext: {
            sig: 'PCCERT_CONTEXT CertDuplicateCertificateContext(PCCERT_CONTEXT pCertContext)',
            handler: (/** @type {number[]} */ [address])=>duplicate(address),
        },

        /** BOOL CertFreeCertificateContext(PCCERT_CONTEXT pCertContext); TRUE for NULL. */
        CertFreeCertificateContext: {
            sig: 'BOOL CertFreeCertificateContext(PCCERT_CONTEXT pCertContext)',
            handler: (/** @type {number[]} */ [address])=>{
                if (address !== 0)
                {
                    release(address);
                }
                return 1;
            },
        },

        /** The store keeps a context of its own; the one passed is the caller's still. */
        CertAddCertificateContextToStore: {
            sig: 'BOOL CertAddCertificateContextToStore(HCERTSTORE hCertStore, '
                + 'PCCERT_CONTEXT pCertContext, DWORD dwAddDisposition, '
                + 'PCCERT_CONTEXT *ppStoreContext)',
            handler: (/** @type {number[]} */ [handle, address, disposition, out])=>{
                const context = contexts.get(address);
                if (!context)
                {
                    return fail(E_INVALIDARG);
                }
                return addToStore(handle, context.certificate, disposition >>> 0,
                    out);
            },
        },

        CertAddEncodedCertificateToStore: {
            sig: 'BOOL CertAddEncodedCertificateToStore(HCERTSTORE hCertStore, '
                + 'DWORD dwCertEncodingType, const BYTE *pbCertEncoded, DWORD cbCertEncoded, '
                + 'DWORD dwAddDisposition, PCCERT_CONTEXT *ppCertContext)',
            handler: (/** @type {number[]} */ [handle, encodingType, pointer, length,
                disposition, out])=>{
                const certificate = !pointer ? null
                    : readCertificate(encodingType >>> 0, pointer, length >>> 0);
                if (!certificate)
                {
                    return fail(CRYPT_E_ASN1_BADTAG);
                }
                return addToStore(handle, certificate, disposition >>> 0, out);
            },
        },

        /**
         * The previous context is freed; the one returned is the caller's to
         * free, or to pass back.
         */
        CertEnumCertificatesInStore: {
            sig: 'PCCERT_CONTEXT CertEnumCertificatesInStore(HCERTSTORE hCertStore, '
                + 'PCCERT_CONTEXT pPrevCertContext)',
            handler: (/** @type {number[]} */ [handle, previous])=>{
                if (!storeOf(handle))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                const members = membersOf(handle);
                let at = 0;
                if (previous !== 0)
                {
                    const was = members.indexOf(previous);
                    release(previous);
                    at = was < 0 ? members.length : was + 1;
                }
                return at < members.length ? duplicate(members[at]) : fail(CRYPT_E_NOT_FOUND);
            },
        },

        /**
         * One simple chain, its trust status in every element and summed into
         * the chain's: the call succeeds whatever the chain's faults are.
         */
        CertGetCertificateChain: {
            sig: 'BOOL CertGetCertificateChain(HCERTCHAINENGINE hChainEngine, '
                + 'PCCERT_CONTEXT pCertContext, LPFILETIME pTime, HCERTSTORE hAdditionalStore, '
                + 'PCERT_CHAIN_PARA pChainPara, DWORD dwFlags, LPVOID pvReserved, '
                + 'PCCERT_CHAIN_CONTEXT *ppChainContext)',
            handler: (/** @type {number[]} */ [engineHandle, address, timePointer, additional,
                parameters, flags, , out])=>{
                const context = contexts.get(address);
                if (!context || !out || !parameters)
                {
                    return fail(E_INVALIDARG);
                }
                let time = host.now();
                if (timePointer !== 0)
                {
                    time = Number(guest.u64(timePointer) / 10000n - 11644473600000n);
                }
                // CERT_USAGE_MATCH: dwType, then CERT_ENHKEY_USAGE a pointer's width on.
                const usage = parameters
                    + CERT_CHAIN_PARA.at(guest.pointerSize).RequestedUsage;
                const kind = guest.u32(usage);
                const usages = usagesAt(guest, usage + guest.pointerSize);
                // HCCE_CURRENT_USER and HCCE_LOCAL_MACHINE (0 and 1) are the
                // default engine; one CertCreateCertificateChainEngine made
                // adds its stores and may trust a root store of its own.
                const engine = engines.get(engineHandle);
                const pool = [...membersOf(context.store),
                    ...additional ? membersOf(additional) : [],
                    ...(engine?.additional ?? []).flatMap(one=>membersOf(one))];
                const { elements, chainError } = buildChain(address,
                    pool.filter(one=>one !== address), time,
                    { and: kind === 0, usages }, flags >>> 0, engine?.exclusiveRoot);
                // The leaf's element holds a reference of its own, as the others do.
                duplicate(address);
                const chain = makeChainContext(elements, chainError, flags >>> 0);
                if (chain === 0)
                {
                    elements.forEach(element=>release(element.address));
                    return fail(ERROR_NOT_ENOUGH_MEMORY);
                }
                guest.setPtr(out, chain);
                return 1;
            },
        },

        CertDuplicateCertificateChain: {
            sig: 'PCCERT_CHAIN_CONTEXT CertDuplicateCertificateChain(PCCERT_CHAIN_CONTEXT)',
            handler: (/** @type {number[]} */ [address])=>{
                const chain = chains.get(address);
                if (!chain)
                {
                    return 0;
                }
                chain.refs++;
                return address;
            },
        },

        CertFreeCertificateChain: {
            sig: 'VOID CertFreeCertificateChain(PCCERT_CHAIN_CONTEXT pChainContext)',
            handler: (/** @type {number[]} */ [address])=>{
                freeChain(address);
                return 0;
            },
        },

        /**
         * TRUE whenever the policy could be applied; its verdict is in the
         * status's dwError, with the chain and element it is about (-1 when
         * it is about neither).
         */
        CertVerifyCertificateChainPolicy: {
            sig: 'BOOL CertVerifyCertificateChainPolicy(LPCSTR pszPolicyOID, '
                + 'PCCERT_CHAIN_CONTEXT pChainContext, PCERT_CHAIN_POLICY_PARA pPolicyPara, '
                + 'PCERT_CHAIN_POLICY_STATUS pPolicyStatus)',
            handler: (/** @type {number[]} */ [policy, address, parameters, status])=>{
                const chain = chains.get(address);
                if (!chain || !status)
                {
                    return fail(E_INVALIDARG);
                }
                const which = policy;
                if (!/** @type {number[]} */ (Object.values(POLICY)).includes(which))
                {
                    host.divergence?.('CertVerifyCertificateChainPolicy',
                        `policy ${which} is not provided`);
                    return fail(CRYPT_E_NOT_FOUND);
                }
                // CERT_CHAIN_POLICY_PARA: cbSize, dwFlags, pvExtraPolicyPara.
                const flags = parameters ? guest.u32(parameters + 4) : 0;
                const extra = parameters ? guest.ptr(parameters + 8) : 0;
                let ignore = 0;
                /** @type {string | null} */
                let serverName = null;
                let client = false;
                if (which === POLICY.SSL && extra !== 0)
                {
                    const at = SSL_POLICY.at(guest.pointerSize);
                    client = guest.u32(extra + at.dwAuthType) === AUTHTYPE_CLIENT;
                    ignore = guest.u32(extra + at.fdwChecks);
                    const name = guest.ptr(extra + at.pwszServerName);
                    serverName = name === 0 ? null : guest.wstr(name, 1024 * 2);
                }
                const { errors, error: chainError } = chain;
                /** The first element with `bit`, or -1. @param {number} bit */
                const elementWith = bit=>errors.findIndex(error=>(error & bit) !== 0);
                /** @type {[number, number]} the error and the element it is about */
                let verdict = [0, -1];
                const checks = [
                    [TRUST_ERROR.IS_NOT_SIGNATURE_VALID, TRUST_E_CERT_SIGNATURE, false],
                    [TRUST_ERROR.IS_UNTRUSTED_ROOT, CERT_E_UNTRUSTEDROOT,
                        (flags & POLICY_IGNORE.UNKNOWN_CA) !== 0
                        || (ignore & SSL_IGNORE.UNKNOWN_CA) !== 0],
                    [TRUST_ERROR.IS_CYCLIC | TRUST_ERROR.IS_PARTIAL_CHAIN, CERT_E_CHAINING, false],
                    [TRUST_ERROR.IS_NOT_TIME_VALID, CERT_E_EXPIRED,
                        (flags & POLICY_IGNORE.NOT_TIME_VALID) !== 0
                        || (ignore & SSL_IGNORE.DATE_INVALID) !== 0],
                    [TRUST_ERROR.IS_NOT_VALID_FOR_USAGE, CERT_E_WRONG_USAGE,
                        (flags & POLICY_IGNORE.WRONG_USAGE) !== 0
                        || (ignore & SSL_IGNORE.WRONG_USAGE) !== 0],
                    [TRUST_ERROR.INVALID_BASIC_CONSTRAINTS, TRUST_E_BASIC_CONSTRAINTS, false],
                    [TRUST_ERROR.INVALID_EXTENSION, CERT_E_CRITICAL, false],
                    [TRUST_ERROR.IS_REVOKED, CRYPT_E_REVOKED, false],
                ];
                for (const [bit, code, excused] of checks)
                {
                    if ((chainError & Number(bit)) !== 0 && !excused)
                    {
                        verdict = [Number(code), elementWith(Number(bit))];
                        break;
                    }
                }
                if (verdict[0] === 0 && which === POLICY.SSL)
                {
                    const leaf = contexts.get(chain.elements[0])?.certificate;
                    const offline = (chainError & TRUST_ERROR.REVOCATION_STATUS_UNKNOWN) !== 0
                        && (ignore & SSL_IGNORE.REVOCATION) === 0
                        && (flags & POLICY_IGNORE.ALL_REV_UNKNOWN) === 0;
                    const wanted = client ? TLS_USAGE.CLIENT_AUTH : TLS_USAGE.SERVER_AUTH;
                    if (offline)
                    {
                        verdict = [CRYPT_E_REVOCATION_OFFLINE,
                            elementWith(TRUST_ERROR.REVOCATION_STATUS_UNKNOWN)];
                    }
                    else if (leaf && serverName !== null && (ignore & SSL_IGNORE.CN_INVALID) === 0
                        && !(leaf.dnsNames.length > 0 ? leaf.dnsNames
                            : leaf.commonName !== null ? [leaf.commonName] : [])
                            .some(name=>nameMatches(name, serverName ?? '')))
                    {
                        verdict = [CERT_E_CN_NO_MATCH, 0];
                    }
                    else if (leaf && (ignore & SSL_IGNORE.WRONG_USAGE) === 0
                        && leaf.extendedKeyUsage !== null
                        && !leaf.extendedKeyUsage.includes(wanted)
                        && !leaf.extendedKeyUsage.includes(USAGE.ANY))
                    {
                        verdict = [CERT_E_WRONG_USAGE, 0];
                    }
                }
                guest.set32(status + 4, verdict[0]);
                guest.set32(status + 8, verdict[0] === 0 || verdict[1] < 0 ? -1 : 0);
                guest.set32(status + 12, verdict[0] === 0 ? -1 : verdict[1]);
                return 1;
            },
        },
        /** The search goes on after the previous context, which is freed. */
        CertFindCertificateInStore: {
            sig: 'PCCERT_CONTEXT CertFindCertificateInStore(HCERTSTORE hCertStore, '
                + 'DWORD dwCertEncodingType, DWORD dwFindFlags, DWORD dwFindType, '
                + 'const void *pvFindPara, PCCERT_CONTEXT pPrevCertContext)',
            handler: (/** @type {number[]} */ [handle, , flags, type, para, previous])=>{
                if (!storeOf(handle))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                const matches = matcherFor(type >>> 0, para, flags >>> 0);
                if (!matches)
                {
                    host.divergence?.('CertFindCertificateInStore',
                        `find type 0x${(type >>> 0).toString(16)} is not provided`);
                    if (previous !== 0)
                    {
                        release(previous);
                    }
                    return fail(CRYPT_E_NOT_FOUND);
                }
                const members = membersOf(handle);
                let at = 0;
                if (previous !== 0)
                {
                    const was = members.indexOf(previous);
                    release(previous);
                    at = was < 0 ? members.length : was + 1;
                }
                for (; at < members.length; at++)
                {
                    if (matches(members[at]))
                    {
                        return duplicate(members[at]);
                    }
                }
                return fail(CRYPT_E_NOT_FOUND);
            },
        },

        /**
         * The count of characters with the terminator; a name not there is
         * the empty string and 1.
         */
        CertGetNameStringA: getNameString('DWORD CertGetNameStringA(PCCERT_CONTEXT pCertContext, '
            + 'DWORD dwType, DWORD dwFlags, void *pvTypePara, LPSTR pszNameString, '
            + 'DWORD cchNameString)', false),
        CertGetNameStringW: getNameString('DWORD CertGetNameStringW(PCCERT_CONTEXT pCertContext, '
            + 'DWORD dwType, DWORD dwFlags, void *pvTypePara, LPWSTR pszNameString, '
            + 'DWORD cchNameString)', true),

        CertGetCertificateContextProperty: {
            sig: 'BOOL CertGetCertificateContextProperty(PCCERT_CONTEXT pCertContext, '
                + 'DWORD dwPropId, void *pvData, DWORD *pcbData)',
            handler: (/** @type {number[]} */ [address, id, out, size])=>{
                if (!contexts.has(address) || !size)
                {
                    return fail(E_INVALIDARG);
                }
                const bytes = propertyBytes(address, id >>> 0, out);
                if (!bytes)
                {
                    return fail(CRYPT_E_NOT_FOUND);
                }
                return answer(at=>/** @type {Uint8Array} */ (
                    propertyBytes(address, id >>> 0,
                        at)), out, size);
            },
        },

        /**
         * A NULL pvData removes the property. Every property is a
         * CRYPT_DATA_BLOB but the key provider record, which is kept by its
         * fields so its pointers can be laid out again where it is read.
         */
        CertSetCertificateContextProperty: {
            sig: 'BOOL CertSetCertificateContextProperty(PCCERT_CONTEXT pCertContext, '
                + 'DWORD dwPropId, DWORD dwFlags, const void *pvData)',
            handler: (/** @type {number[]} */ [address, id, , data])=>{
                if (!contexts.has(address))
                {
                    return fail(E_INVALIDARG);
                }
                const properties = propertiesOf(address);
                if (!data)
                {
                    properties.delete(id >>> 0);
                    return 1;
                }
                if ((id >>> 0) === PROP.KEY_PROV_INFO)
                {
                    const at = CRYPT_KEY_PROV_INFO.at(guest.pointerSize);
                    const text = (/** @type {number} */ pointer)=>(pointer === 0 ? null
                        : guest.wstr(pointer, 1024 * 2));
                    properties.set(PROP.KEY_PROV_INFO, {
                        container: text(guest.ptr(data + at.pwszContainerName)),
                        provider: text(guest.ptr(data + at.pwszProvName)),
                        type: guest.u32(data + at.dwProvType),
                        flags: guest.u32(data + at.dwFlags),
                        keySpec: guest.u32(data + at.dwKeySpec) });
                    return 1;
                }
                properties.set(id >>> 0, blobBytes(guest, data));
                return 1;
            },
        },

        CertCompareCertificateName: {
            sig: 'BOOL CertCompareCertificateName(DWORD dwCertEncodingType, '
                + 'PCERT_NAME_BLOB pCertName1, PCERT_NAME_BLOB pCertName2)',
            handler: (/** @type {number[]} */ [, first, second])=>{
                const a = blobRange(guest, first);
                const b = blobRange(guest, second);
                return a.length === b.length
                    && compareGuestBytes(guest.foldBytes, a.data, b.data, a.length) === 0 ? 1 : 0;
            },
        },

        /** -1 before the certificate's validity, 1 after it, 0 inside; NULL is now. */
        CertVerifyTimeValidity: {
            sig: 'LONG CertVerifyTimeValidity(LPFILETIME pTimeToVerify, PCERT_INFO pCertInfo)',
            handler: (/** @type {number[]} */ [timePointer, info])=>{
                const now = timePointer !== 0 ? guest.u64(timePointer)
                    : (BigInt(Math.round(host.now())) + 11644473600000n) * 10000n;
                if (now < guest.u64(info + shape.info.notBefore))
                {
                    return -1;
                }
                return now > guest.u64(info + shape.info.notAfter) ? 1 : 0;
            },
        },

        /**
         * A certificate with no usage restriction answers an empty list and
         * CRYPT_E_NOT_FOUND in the last error: valid for every usage.
         */
        CertGetEnhancedKeyUsage: {
            sig: 'BOOL CertGetEnhancedKeyUsage(PCCERT_CONTEXT pCertContext, DWORD dwFlags, '
                + 'PCERT_ENHKEY_USAGE pUsage, DWORD *pcbUsage)',
            handler: (/** @type {number[]} */ [address, flags, out, size])=>{
                const certificate = certificateAt(address);
                if (!certificate || !size)
                {
                    return fail(E_INVALIDARG);
                }
                const fromExtension = ((flags >>> 0) & CERT_FIND_PROP_ONLY_ENHKEY_USAGE_FLAG) !== 0
                    ? null : certificate.extendedKeyUsage;
                const usages = fromExtension ?? [];
                const result = answer(at=>enhancedKeyUsage(usages, at), out,
                    size);
                if (result === 1 && fromExtension === null)
                {
                    host.setLastError(CRYPT_E_NOT_FOUND);
                }
                return result;
            },
        },

        /**
         * The key usage extension's bits, from the CERT_INFO's extensions; FALSE
         * with no error when the certificate has none.
         */
        CertGetIntendedKeyUsage: {
            sig: 'BOOL CertGetIntendedKeyUsage(DWORD dwCertEncodingType, PCERT_INFO pCertInfo, '
                + 'BYTE *pbKeyUsage, DWORD cbKeyUsage)',
            handler: (/** @type {number[]} */ [, info, out, length])=>{
                const count = guest.u32(info + shape.info.extensionCount);
                const list = guest.ptr(info + shape.info.extensions);
                for (let i = 0; i < Math.min(count, 256); i++)
                {
                    const at = list + i * shape.extension.size;
                    if (guest.cstr(guest.ptr(at), 64) !== '2.5.29.15')
                    {
                        continue;
                    }
                    const value = blobBytes(guest, at + shape.extension.value);
                    let bits;
                    try
                    {
                        bits = readBitString(readNode(value)).bits;
                    }
                    catch (e){
                        if (!(e instanceof DerError))
                        {
                            throw e;
                        }
                        return fail(CRYPT_E_ASN1_BADTAG);
                    }
                    // The bits, and zeros to the buffer's length: made as they
                    // are written, so a length the buffer does not have faults
                    // where it ends.
                    writeRecords(guest, out, length >>> 0, (chunk, offset)=>{
                        chunk.fill(0);
                        chunk.set(bits.subarray(offset, offset + chunk.length));
                    });
                    return 1;
                }
                guest.fill(out, 0, length >>> 0);
                host.setLastError(0);
                return 0;
            },
        },

        CertFindExtension: {
            sig: 'PCERT_EXTENSION CertFindExtension(LPCSTR pszObjId, DWORD cExtensions, '
                + 'CERT_EXTENSION rgExtensions[])',
            handler: (/** @type {number[]} */ [oid, count, list])=>{
                if (!oid)
                {
                    return fail(E_INVALIDARG);
                }
                const wanted = guest.cstr(oid, 128);
                for (let i = 0; i < Math.min(count >>> 0, 256); i++)
                {
                    const at = list + i * shape.extension.size;
                    if (guest.cstr(guest.ptr(at), 128) === wanted)
                    {
                        return at;
                    }
                }
                return fail(CRYPT_E_NOT_FOUND);
            },
        },

        /**
         * Nothing changes a store from outside here, so resynchronising has
         * nothing to do and a change notification is never signalled.
         */
        CertControlStore: {
            sig: 'BOOL CertControlStore(HCERTSTORE hCertStore, DWORD dwFlags, DWORD dwCtrlType, '
                + 'void const *pvCtrlPara)',
            handler: (/** @type {number[]} */ [handle, , control])=>{
                if (!storeOf(handle))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                return /** @type {number[]} */ (Object.values(STORE_CTRL)).includes(control >>> 0)
                    ? 1 : fail(ERROR_CALL_NOT_IMPLEMENTED);
            },
        },

        /**
         * The engine's additional stores join every chain built with it; an
         * exclusive root store (Windows 7's field) stands in for ROOT.
         */
        CertCreateCertificateChainEngine: {
            sig: 'BOOL CertCreateCertificateChainEngine(PCERT_CHAIN_ENGINE_CONFIG pConfig, '
                + 'HCERTCHAINENGINE *phChainEngine)',
            handler: (/** @type {number[]} */ [config, out])=>{
                if (!config || !out)
                {
                    return fail(E_INVALIDARG);
                }
                const { pointerSize } = guest;
                const at = ENGINE_CONFIG.at(pointerSize);
                const size = guest.u32(config);
                const count = guest.u32(config + at.cAdditionalStore);
                const list = guest.ptr(config + at.rghAdditionalStore);
                const hold = (/** @type {number} */ handle)=>{
                    const store = storeOf(handle);
                    if (!store)
                    {
                        return 0;
                    }
                    store.refs++;
                    return handleOf(store);
                };
                const additional = Array.from({ length: Math.min(count, 64) },
                    (_, i)=>hold(guest.ptr(list + i * pointerSize))).filter(handle=>handle !== 0);
                const root = size >= at.SIZE ? guest.ptr(config + at.hExclusiveRoot) : 0;
                const exclusiveRoot = root !== 0 ? hold(root) : 0;
                const engine = nextEngine;
                nextEngine += 4;
                engines.set(engine, { additional, exclusiveRoot });
                guest.setPtr(out, engine);
                return 1;
            },
        },

        CertFreeCertificateChainEngine: {
            sig: 'VOID CertFreeCertificateChainEngine(HCERTCHAINENGINE hChainEngine)',
            handler: (/** @type {number[]} */ [handle])=>{
                const engine = engines.get(handle);
                if (engine)
                {
                    engines.delete(handle);
                    [...engine.additional, engine.exclusiveRoot].filter(one=>one !== 0)
                        .forEach(closeStore);
                }
                return 0;
            },
        },

        /**
         * The one find type is a client certificate with a private key, and no
         * certificate here has one.
         */
        CertFindChainInStore: {
            sig: 'PCCERT_CHAIN_CONTEXT CertFindChainInStore(HCERTSTORE hCertStore, '
                + 'DWORD dwCertEncodingType, DWORD dwFindFlags, DWORD dwFindType, '
                + 'const void *pvFindPara, PCCERT_CHAIN_CONTEXT pPrevChainContext)',
            handler: (/** @type {number[]} */ [, , , , , previous])=>{
                if (previous !== 0)
                {
                    freeChain(previous);
                }
                return fail(CRYPT_E_NOT_FOUND);
            },
        },

        /** No key container holds a private key on this machine. */
        CryptAcquireCertificatePrivateKey: {
            sig: 'BOOL CryptAcquireCertificatePrivateKey(PCCERT_CONTEXT pCert, DWORD dwFlags, '
                + 'void *pvParameters, HCRYPTPROV_OR_NCRYPT_KEY_HANDLE *phCryptProvOrNCryptKey, '
                + 'DWORD *pdwKeySpec, BOOL *pfCallerFreeProvOrNCryptKey)',
            handler: ()=>fail(CRYPT_E_NO_KEY_PROPERTY),
        },

        /** Making one needs a key pair this machine cannot generate. */
        CertCreateSelfSignCertificate: {
            sig: 'PCCERT_CONTEXT CertCreateSelfSignCertificate(HCRYPTPROV_OR_NCRYPT_KEY_HANDLE, '
                + 'PCERT_NAME_BLOB, DWORD, PCRYPT_KEY_PROV_INFO, PCRYPT_ALGORITHM_IDENTIFIER, '
                + 'PSYSTEMTIME, PSYSTEMTIME, PCERT_EXTENSIONS)',
            handler: ()=>{
                host.divergence?.('CertCreateSelfSignCertificate',
                    'no key pair can be generated: refused as a provider without the algorithm');
                return fail(NTE_NOT_SUPPORTED);
            },
        },

        /**
         * A PFX's bags are sealed with password-based ciphers this build does
         * not carry, so none is opened.
         */
        PFXImportCertStore: {
            sig: 'HCERTSTORE PFXImportCertStore(CRYPT_DATA_BLOB *pPFX, LPCWSTR szPassword, '
                + 'DWORD dwFlags)',
            handler: ()=>{
                host.divergence?.('PFXImportCertStore', 'PKCS #12 files are not opened');
                return fail(NTE_BAD_DATA);
            },
        },

        /**
         * A certificate (DER or base64), a PKCS #7 SignedData, or the one a
         * signed PE image carries; the store holds the certificates found and
         * the message answers CryptMsgGetParam.
         */
        CryptQueryObject: {
            sig: 'BOOL CryptQueryObject(DWORD dwObjectType, const void *pvObject, '
                + 'DWORD dwExpectedContentTypeFlags, DWORD dwExpectedFormatTypeFlags, '
                + 'DWORD dwFlags, DWORD *pdwMsgAndCertEncodingType, DWORD *pdwContentType, '
                + 'DWORD *pdwFormatType, HCERTSTORE *phCertStore, HCRYPTMSG *phMsg, '
                + 'const void **ppvContext)',
            handler: (/** @type {number[]} */ [objectType, object, contentTypes, formatTypes, ,
                encodingOut, contentOut, formatOut, storeOut, messageOut, contextOut])=>{
                const wanted = contentTypes >>> 0;
                const formats = formatTypes >>> 0;
                const embedded = (wanted & (1 << CONTENT.PKCS7_SIGNED_EMBED)) !== 0;
                /** @param {ReturnType<typeof queryContent>} found */
                const finish = found=>{
                    if (!found)
                    {
                        return fail(CRYPT_E_NO_MATCH);
                    }
                    /** @param {number} at @param {number} value */
                    const put = (at, value)=>{
                        if (at !== 0)
                        {
                            guest.set32(at, value);
                        }
                    };
                    put(encodingOut, X509_ASN_ENCODING | PKCS_7_ASN_ENCODING);
                    put(contentOut, found.type);
                    put(formatOut, found.format);
                    const certificates = 'certificate' in found && found.certificate
                        ? [found.certificate] : found.signed?.certificates ?? [];
                    if (storeOut !== 0)
                    {
                        const store = handleOf({ refs: 1, held: [] });
                        for (const certificate of certificates)
                        {
                            const address = makeContext(certificate, store);
                            if (address !== 0)
                            {
                            /** @type {Store} */ (storeOf(store)).held.push(address);
                            }
                        }
                        guest.setPtr(storeOut, store);
                    }
                    if (messageOut !== 0)
                    {
                        if (found.signed && found.message)
                        {
                            const handle = nextMessage;
                            nextMessage += 4;
                            // The message's own copy: what it was read from is the file's.
                            const der = found.message.slice();
                            messages.set(handle, { ...parseSignedData(der), der });
                            guest.setPtr(messageOut, handle);
                        }
                        else
                        {
                            guest.setPtr(messageOut, 0);
                        }
                    }
                    if (contextOut !== 0)
                    {
                        guest.setPtr(contextOut, found.type === CONTENT.CERT
                            ? makeContext(certificates[0], 0) : 0);
                    }
                    return 1;
                };
                if ((objectType >>> 0) === QUERY_OBJECT.FILE)
                {
                    return queryFile(fileNameAt(guest, object), wanted, formats, finish);
                }
                if ((objectType >>> 0) !== QUERY_OBJECT.BLOB)
                {
                    return fail(E_INVALIDARG);
                }
                const bytes = blobBytes(guest, object);
                // An installer database's signature is read out of its streams,
                // which waits; the other forms answer at once.
                if (embedded && !readSubject(bytes) && bytes[0] === 0xd0 && bytes[1] === 0xcf)
                {
                    return andThen(msiSubject(bytesFile(bytes)), subject=>finish(
                        queryContent(bytes, wanted, formats, subject)));
                }
                return finish(queryContent(bytes, wanted, formats));
            },
        },

        /**
         * The message's type, content, counts, its certificates by index and a
         * signer's issuer and serial number (CERT_INFO with those two filled).
         */
        CryptMsgGetParam: {
            sig: 'BOOL CryptMsgGetParam(HCRYPTMSG hCryptMsg, DWORD dwParamType, DWORD dwIndex, '
                + 'void *pvData, DWORD *pcbData)',
            handler: (/** @type {number[]} */ [handle, type, index, out, size])=>{
                const message = messages.get(handle);
                if (!message || !size)
                {
                    return fail(E_INVALIDARG);
                }
                /** A DWORD's bytes. @param {number} value */
                const counted = value=>new Uint8Array(Uint32Array.of(value).buffer);
                switch (type >>> 0)
                {
                    case MSG_PARAM.TYPE:
                        return answer(counted(CMSG_SIGNED), out, size);
                    case MSG_PARAM.CONTENT:
                        return answer(message.content ? contentsOf(message.content)
                            : new Uint8Array(0), out, size);
                    case MSG_PARAM.SIGNER_COUNT:
                        return answer(counted(message.signers.length), out,
                            size);
                    case MSG_PARAM.CERT_COUNT:
                        return answer(counted(message.certificates.length), out,
                            size);
                    case MSG_PARAM.CERT: {
                        const certificate = message.certificates[index >>> 0];
                        return certificate ? answer(certificate.encoded, out,
                            size)
                            : fail(CRYPT_E_INVALID_INDEX);
                    }
                    case MSG_PARAM.SIGNER_INFO: {
                        const signer = message.signers[index >>> 0];
                        return signer ? answer(at=>signerInfoBlock(signer, at), out,
                            size) : fail(CRYPT_E_INVALID_INDEX);
                    }
                    case MSG_PARAM.SIGNER_CERT_INFO: {
                        const signer = message.signers[index >>> 0];
                        if (!signer)
                        {
                            return fail(CRYPT_E_INVALID_INDEX);
                        }
                        return answer(at=>{
                            const serial = Uint8Array.from(signer.serial).reverse();
                            const { info: I, blobData } = shape;
                            const made = new Uint8Array(I.size + serial.length
                                + signer.issuer.length);
                            const port = bufferPort(made, shape.pointer);
                            port.set32(I.serial, serial.length);
                            port.setPtr(I.serial + blobData, at + I.size);
                            port.set32(I.issuer, signer.issuer.length);
                            port.setPtr(I.issuer + blobData, at + I.size + serial.length);
                            made.set(serial, I.size);
                            made.set(signer.issuer, I.size + serial.length);
                            return made;
                        }, out, size);
                    }
                    default:
                        host.divergence?.('CryptMsgGetParam',
                            `parameter ${type >>> 0} is not kept`);
                        return fail(CRYPT_E_INVALID_MSG_TYPE);
                }
            },
        },

        /**
         * The first signer - or the one at *pdwSignerIndex with
         * CMSG_USE_SIGNER_INDEX_FLAG - whose certificate the message carries
         * and whose signature over the content verifies under its key; with
         * CMSG_SIGNER_ONLY_FLAG found, not verified. The certificate is
         * answered as a context to free. Signer stores are not searched: a
         * message trusted only by them (CMSG_TRUSTED_SIGNER_FLAG) has no signer
         * here, CRYPT_E_NO_TRUSTED_SIGNER.
         */
        CryptMsgGetAndVerifySigner: {
            sig: 'BOOL CryptMsgGetAndVerifySigner(HCRYPTMSG hCryptMsg, DWORD cSignerStore, '
                + 'HCERTSTORE *rghSignerStore, DWORD dwFlags, PCCERT_CONTEXT *ppSigner, '
                + 'DWORD *pdwSignerIndex)',
            handler: (/** @type {number[]} */ [handle, , , flags, signerOut, indexAt])=>{
                const message = messages.get(handle);
                if (!message)
                {
                    return fail(E_INVALIDARG);
                }
                if (((flags >>> 0) & CMSG_TRUSTED_SIGNER_FLAG) !== 0)
                {
                    return fail(CRYPT_E_NO_TRUSTED_SIGNER);
                }
                const only = ((flags >>> 0) & CMSG_USE_SIGNER_INDEX_FLAG) !== 0
                    ? guest.u32(indexAt) : -1;
                const covered = message.content ? signedContent(message.content)
                    : new Uint8Array(0);
                for (let index = 0; index < message.signers.length; index++)
                {
                    if (only >= 0 && index !== only)
                    {
                        continue;
                    }
                    const signer = message.signers[index];
                    const certificate = signerCertificate(message.certificates, signer);
                    if (!certificate || (((flags >>> 0) & CMSG_SIGNER_ONLY_FLAG) === 0
                        && checkSigner(signer, certificate.publicKey, covered) !== 'ok'))
                    {
                        continue;
                    }
                    if (signerOut !== 0)
                    {
                        guest.setPtr(signerOut, makeContext(certificate, 0));
                    }
                    if (indexAt !== 0)
                    {
                        guest.set32(indexAt, index);
                    }
                    return 1;
                }
                return fail(only >= message.signers.length ? CRYPT_E_INVALID_INDEX
                    : CRYPT_E_NO_TRUSTED_SIGNER);
            },
        },

        /** BOOL CryptMsgClose(HCRYPTMSG hCryptMsg); TRUE for NULL. */
        CryptMsgClose: {
            sig: 'BOOL CryptMsgClose(HCRYPTMSG hCryptMsg)',
            handler: (/** @type {number[]} */ [handle])=>{
                messages.delete(handle);
                return 1;
            },
        },

        /**
         * The subject an encoded signed structure or a certificate context;
         * the issuer a public key, a certificate or a chain's next element.
         * RSA signatures only.
         */
        CryptVerifyCertificateSignatureEx: {
            sig: 'BOOL CryptVerifyCertificateSignatureEx(HCRYPTPROV_LEGACY hCryptProv, '
                + 'DWORD dwCertEncodingType, DWORD dwSubjectType, void *pvSubject, '
                + 'DWORD dwIssuerType, void *pvIssuer, DWORD dwFlags, void *pvExtra)',
            handler: (/** @type {number[]} */ [, , subjectType, subject, issuerType, issuer])=>{
                /** @type {Uint8Array | null} */
                let signed = null;
                if ((subjectType >>> 0) === VERIFY_SUBJECT.BLOB)
                {
                    signed = blobBytes(guest, subject);
                }
                else if ((subjectType >>> 0) === VERIFY_SUBJECT.CERT)
                {
                    signed = certificateAt(subject)?.encoded ?? null;
                }
                const parts = signed ? signedParts(signed) : null;
                if (!parts)
                {
                    return fail(E_INVALIDARG);
                }
                /** @type {import('../crypto/signature.js').RsaKey | null} */
                let key;
                switch (issuerType >>> 0)
                {
                    case VERIFY_ISSUER.PUBKEY: {
                        key = rsaKeyFromBits(blobBytes(guest, issuer + shape.publicKey.bits));
                        break;
                    }
                    case VERIFY_ISSUER.CERT:
                        key = certificateAt(issuer)?.publicKey ?? null;
                        break;
                    case VERIFY_ISSUER.CHAIN:
                        key = certificateAt(guest.ptr(issuer
                            + CHAIN_ELEMENT.at(guest.pointerSize).pCertContext))?.publicKey
                            ?? null;
                        break;
                    default:
                        return fail(E_INVALIDARG);
                }
                if (!key)
                {
                    return fail(NTE_BAD_ALGID);
                }
                return verifySigned(key, parts.algorithm, parts.tbs, parts.signature)
                    ? 1 : fail(NTE_BAD_SIGNATURE);
            },
        },
    };
}
