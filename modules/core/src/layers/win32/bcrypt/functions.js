/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * bcrypt -- Cryptography API: Next Generation, the parts of it a program
 * reaches for random bytes, a digest and a symmetric cipher: the system's
 * generator, by the flag that names it or through an RNG algorithm handle, the
 * MD4, MD5, SHA-1 and SHA-256 hashes, plain or keyed (HMAC), and AES keys in
 * CBC or ECB, padded (PKCS #7) or not.
 *
 * Vista's C runtime and anything built against a newer SDK fill their seeds
 * from BCryptGenRandom where XP's took RtlGenRandom; both draw on the same
 * source here, the host's cryptographic generator. Every other algorithm is
 * refused as one no provider implements, which is what a program checks for
 * before it falls back to its own code.
 */

import { writeRecords } from '../../../system/records.js';
import { visitRecords } from '../../../system/byte-source.js';
import { aesScheduleBytes, createAes } from '../crypto/aes.js';
import { createMd4, createMd5, createSha1, createSha256, feedDigest } from '../crypto/digest.js';
import { SharedBlock } from '../common/owned-bytes.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { verifyGuestRange } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';
import { partsOf } from '../../../system/signature.js';

const STATUS_SUCCESS = 0;
const STATUS_NO_MEMORY = 0xc0000017 | 0;
const STATUS_INVALID_HANDLE = 0xc0000008 | 0;
const STATUS_INVALID_PARAMETER = 0xc000000d | 0;
const STATUS_NOT_FOUND = 0xc0000225 | 0;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023 | 0;
const STATUS_NOT_SUPPORTED = 0xc00000bb | 0;
const STATUS_INVALID_BUFFER_SIZE = 0xc0000206 | 0;
/** A padded decryption whose last block's padding is not PKCS #7's. */
const STATUS_DATA_ERROR = 0xc000003e | 0;

/** BCryptEncrypt's and BCryptDecrypt's flag: the data is padded to whole blocks. */
const BCRYPT_BLOCK_PADDING = 0x1;
/** AES's block, in bytes. */
const AES_BLOCK = 16;
const AES_BATCH = 16 * 1024;
/** The chaining modes a key runs in (BCRYPT_CHAINING_MODE's values); CBC the default. */
const CHAINING_MODES = new Set(['ChainingModeCBC', 'ChainingModeECB']);

/** BCRYPT_KEY_DATA_BLOB: the blob type a symmetric key is imported and exported as. */
const KEY_DATA_BLOB = 'KeyDataBlob';
/** BCRYPT_KEY_DATA_BLOB_MAGIC, "KDBM", and the header before the key: magic, version, length. */
const KEY_DATA_BLOB_MAGIC = 0x4d42444b;
const KEY_DATA_BLOB_HEADER = 12;

/** BCryptOpenAlgorithmProvider's flag: the hash is keyed, an HMAC. */
const BCRYPT_ALG_HANDLE_HMAC_FLAG = 0x8;

/** The hashes, by the name an algorithm handle is opened by. */
const HASHES = new Map([
    ['MD4', { create: createMd4, size: 16 }],
    ['MD5', { create: createMd5, size: 16 }],
    ['SHA1', { create: createSha1, size: 20 }],
    ['SHA256', { create: createSha256, size: 32 }],
]);

/** The bytes of each hash's block, the HMAC key's length. */
const HASH_BLOCK = 64;

/**
 * Hash object bytes BCryptGetProperty(BCRYPT_OBJECT_LENGTH) asks a caller to
 * hand CreateHash. The state is kept here, so any size will do; this one is
 * not zero, which a caller that allocates it checks.
 */
const HASH_OBJECT_LENGTH = 64;

/** BCryptGenRandom's flag: the system's generator, with no handle. */
const BCRYPT_USE_SYSTEM_PREFERRED_RNG = 0x2;

/** Windows 10's pseudo-handle for the RNG algorithm, which needs no opening. */
const BCRYPT_RNG_ALG_HANDLE = 0x81;

/** The algorithm names an RNG handle is opened by (bcrypt.h). */
const RNG_ALGORITHMS = new Set(['RNG', 'FIPS186DSARNG', 'DUALECRNG']);

/**
 * Handles of their own, apart from the kernel's: a BCRYPT_ALG_HANDLE is a
 * pointer on Windows, never closed with CloseHandle.
 */
const HANDLE_BASE = 0x5d000000;
const HANDLE_STRIDE = 8;

/** Text an algorithm name may run to. */
const MAX_NAME = 64;

/**
 * @typedef {Object} BcryptHost
 * @property {import('../common/guest.js').Guest} guest
 */

/**
 * The guest's buffer filled from the host's cryptographic generator, a chunk
 * at a time as it is drawn: a count the buffer does not have faults at its
 * first chunk, as Windows' fill faults at the first byte not there, before
 * gigabytes are drawn for nowhere.
 *
 * @param {BcryptHost} host @param {number} buffer @param {number} count
 */
const fillRandom = (host, buffer, count)=>writeRecords(host.guest, buffer, count,
    chunk=>void crypto.getRandomValues(chunk));

/**
 * A complete batch, with source and destination allowed to coincide.
 * @param {ReturnType<typeof createAes>} aes
 * @param {boolean} encrypting @param {boolean} cbc
 * @param {Uint8Array} chain @param {Uint8Array} block
 * @param {Uint8Array} source @param {Uint8Array} out
 * @param {number} available @param {number} pad
 */
function cipherBlocks(aes, encrypting, cbc, chain, block, source, out, available, pad){
    for (let at = 0; at < out.length; at += AES_BLOCK)
    {
        for (let i = 0; i < AES_BLOCK; i++)
        {
            const value = at + i < available ? source[at + i] : pad;
            block[i] = value ^ (encrypting && cbc ? chain[i] : 0);
        }
        if (encrypting)
        {
            aes.encrypt(block, block);
            if (cbc)
            {
                chain.set(block);
            }
        }
        else
        {
            aes.decrypt(block, block);
            if (cbc)
            {
                for (let i = 0; i < AES_BLOCK; i++)
                {
                    block[i] ^= chain[i];
                    chain[i] = source[at + i];
                }
            }
        }
        out.set(block, at);
    }
}

/** @param {BcryptHost} host */
export function createBcryptFunctions(host){
    const { guest } = host;
    /** @type {Map<number, { name: string, hmac: boolean, chaining?: string }>} */
    const algorithms = new Map();
    /**
     * Each symmetric key: its cipher, its bytes and its chaining mode.
     *
     * @type {Map<number, { secret: SharedBlock, aes: ReturnType<typeof createAes>,
     *     chaining: string }>}
     */
    const keys = new Map();
    // Synchronous calls on this provider share one wiped batch to avoid
    // placing work for every block-sized call. The last key returns it.
    /** @type {ByteRange | null} */
    let spare = null;
    /**
     * Each hash in progress: its digest so far, for an HMAC the outer
     * digest's key block, and whether it was finished.
     *
     * @type {Map<number, { algorithm: string, digest: import('../crypto/digest.js').Digest,
     *     outer: SharedBlock | null, finished: boolean }>}
     */
    const hashes = new Map();
    let next = HANDLE_BASE;
    const handle = ()=>{
        const made = next;
        next += HANDLE_STRIDE;
        return made;
    };
    /** @param {string} name */
    const hashOf = name=>{
        const hash = HASHES.get(name);
        if (!hash)
        {
            throw new RangeError('unknown hash algorithm');
        }
        return hash;
    };
    /** @param {string} name */
    const digestOf = name=>hashOf(name).create();
    /** @param {string} name */
    const digestLength = name=>hashOf(name).size;

    /**
     * @param {number} out @param {number} at @param {number} length @param {string} chaining
     */
    const storeKey = (out, at, length, chaining)=>{
        let secret;
        try
        {
            secret = new SharedBlock(guest.run, aesScheduleBytes(length));
            // Only the prefix can be exported. The entire schedule is
            // shared by duplicates and wiped on the last release.
            secret.used = length;
            const prefix = secret.result();
            guest.snapshot(at, length, prefix);
            const aes = createAes(prefix, secret.bytes);
            const made = handle();
            guest.setPtr(out, made);
            keys.set(made, { secret, aes, chaining });
            return STATUS_SUCCESS;
        }
        catch (e){
            secret?.release();
            if (roomDenied(e))
            {
                return STATUS_NO_MEMORY;
            }
            throw e;
        }
    };

    /**
     * Fill the outer block once. The inner digest consumes its version now.
     * @param {string} name @param {import('../crypto/digest.js').Digest} digest
     * @param {number} secret @param {number} length @param {Uint8Array} padded
     */
    const startHmac = (name, digest, secret, length, padded)=>{
        padded.fill(0);
        if (length > HASH_BLOCK)
        {
            const long = digestOf(name);
            guest.foldBytes(secret, length, feedDigest, long);
            padded.set(long.digest());
        }
        else if (length)
        {
            guest.snapshot(secret, length, padded);
        }
        for (let i = 0; i < HASH_BLOCK; i++)
        {
            padded[i] ^= 0x36;
        }
        digest.update(padded);
        for (let i = 0; i < HASH_BLOCK; i++)
        {
            padded[i] ^= 0x36 ^ 0x5c;
        }
    };

    /**
     * BCryptEncrypt's and BCryptDecrypt's work: the data through the key in its
     * chaining mode, block by block. With no output buffer, the bytes it would
     * take; with BCRYPT_BLOCK_PADDING, PKCS #7 padding added, or checked and
     * taken off; without it, whole blocks only. In CBC the IV is left as the last
     * cipher block, so the next call goes on along the chain.
     *
     * @param {number[]} args @param {boolean} encrypting
     */
    const crypt = (args, encrypting)=>{
        const [key, input, inputLength, , iv, ivLength, output, room, result, flags] = args;
        const held = keys.get(key >>> 0);
        if (!held)
        {
            return STATUS_INVALID_HANDLE;
        }
        if (!result)
        {
            return STATUS_INVALID_PARAMETER;
        }
        const length = inputLength >>> 0;
        const padded = (flags & BCRYPT_BLOCK_PADDING) !== 0;
        const cbc = held.chaining === 'ChainingModeCBC';
        const chained = cbc && iv !== 0;
        if (chained && (ivLength >>> 0) !== AES_BLOCK)
        {
            return STATUS_INVALID_PARAMETER;
        }
        if ((!padded || !encrypting) && length % AES_BLOCK !== 0)
        {
            return STATUS_INVALID_BUFFER_SIZE;
        }
        const needed = encrypting && padded
            ? (Math.floor(length / AES_BLOCK) + 1) * AES_BLOCK : length;
        if (!output)
        {
            guest.set32(result, needed);
            return STATUS_SUCCESS;
        }
        const unpad = !encrypting && padded;
        if (unpad && !length)
        {
            return STATUS_DATA_ERROR;
        }
        if (!unpad && (room >>> 0) < needed)
        {
            guest.set32(result, needed);
            return STATUS_BUFFER_TOO_SMALL;
        }
        let from = wholeAddress(input);
        const to = wholeAddress(output);
        const count = wholeAddress(result);
        if (length)
        {
            verifyGuestRange(guest, from, length);
        }
        if (spare && spare.run !== guest.run)
        {
            spare.dispose();
            spare = null;
        }
        const work = spare ?? new ByteRange(guest.run);
        spare = null;
        const body = unpad ? length - AES_BLOCK : needed;
        const batch = Math.min(body, AES_BATCH);
        const used = batch + (unpad ? 4 : 2) * AES_BLOCK;
        try
        {
            work.reserve(used);
            const bytes = work.bytes;
            const chain = bytes.subarray(0, AES_BLOCK);
            const block = bytes.subarray(AES_BLOCK, 2 * AES_BLOCK);
            if (chained)
            {
                guest.snapshot(iv, AES_BLOCK, chain);
            }
            else
            {
                chain.fill(0);
            }
            // Validate the last block before any output. Keep both its
            // plaintext and the ciphertext needed for the final CBC IV.
            let size = needed;
            const tail = unpad ? bytes.subarray(32, 48) : null;
            const last = unpad ? bytes.subarray(48, 64) : null;
            if (tail && last)
            {
                guest.snapshot(from + body, AES_BLOCK, last);
                held.aes.decrypt(last, tail);
                if (cbc)
                {
                    if (body)
                    {
                        guest.snapshot(from + body - AES_BLOCK, AES_BLOCK, block);
                    }
                    const previous = body ? block : chain;
                    for (let i = 0; i < AES_BLOCK; i++)
                    {
                        tail[i] ^= previous[i];
                    }
                }
                const pad = tail[AES_BLOCK - 1];
                if (!pad || pad > AES_BLOCK)
                {
                    return STATUS_DATA_ERROR;
                }
                for (let i = AES_BLOCK - pad; i < AES_BLOCK; i++)
                {
                    if (tail[i] !== pad)
                    {
                        return STATUS_DATA_ERROR;
                    }
                }
                size -= pad;
                if ((room >>> 0) < size)
                {
                    guest.set32(result, size);
                    return STATUS_BUFFER_TOO_SMALL;
                }
            }
            verifyGuestRange(guest, count, 4, 'write');
            if (size)
            {
                verifyGuestRange(guest, to, size, 'write');
            }
            if (chained)
            {
                verifyGuestRange(guest, iv, AES_BLOCK, 'write');
            }
            const inputBytes = Math.min(length, body);
            const forward = inputBytes > batch && to > from && to < from + inputBytes;
            // Keep the preceding result in the other half of the same batch
            // until its entire destination has been consumed as input.
            const delayed = forward && to - from <= batch / 2;
            if (forward && !delayed)
            {
                // A wider shift cannot fit. Move within guest memory first.
                guest.copy(to, from, inputBytes, true);
                from = to;
            }
            const step = delayed ? batch / 2 : batch;
            let window = bytes.subarray(used - step, used);
            let prior = delayed ? bytes.subarray(used - batch, used - step) : null;
            /** @param {Uint8Array} source @param {number} first */
            const consume = (source, first)=>{
                const start = first * AES_BLOCK;
                const target = start || source.length !== step
                    ? window.subarray(start, start + source.length) : window;
                cipherBlocks(held.aes, encrypting, cbc, chain, block, source, target,
                    source.length, 0);
            };
            for (let done = 0; done < body; done += step)
            {
                const span = Math.min(body - done, step);
                const available = Math.min(span, inputBytes - done);
                const whole = available - available % AES_BLOCK;
                if (whole)
                {
                    // The last output slot can carry a torn block until
                    // that slot itself is filled, including in place.
                    visitRecords(guest.foldBytes, from + done, whole / AES_BLOCK, AES_BLOCK,
                        consume, window.subarray(-AES_BLOCK));
                }
                if (whole < span)
                {
                    const final = window.subarray(whole, span);
                    const remainder = available - whole;
                    if (remainder)
                    {
                        guest.snapshot(from + done + whole, remainder, final);
                    }
                    cipherBlocks(held.aes, encrypting, cbc, chain, block, final, final,
                        remainder, needed - length);
                }
                if (prior && done)
                {
                    guest.setBytes(to + done - step, prior);
                }
                if (!prior || done + span === body)
                {
                    guest.setBytes(to + done, span === step ? window : window.subarray(0, span));
                }
                if (prior)
                {
                    const swap = prior;
                    prior = window;
                    window = swap;
                }
            }
            if (tail && size > body)
            {
                guest.setBytes(to + body, tail.subarray(0, size - body));
            }
            // Preserve result -> output -> IV precedence even for aliases.
            if (count + 4 <= to || count >= to + size)
            {
                guest.set32(count, size);
            }
            else
            {
                for (let i = 0; i < 4; i++)
                {
                    if (count + i < to || count + i >= to + size)
                    {
                        guest.set8(count + i, size >>> (8 * i));
                    }
                }
            }
            if (chained)
            {
                guest.setBytes(iv, last ?? chain);
            }
            return STATUS_SUCCESS;
        }
        catch (e){
            if (roomDenied(e))
            {
                return STATUS_NO_MEMORY;
            }
            throw e;
        }
        finally
        {
            work.bytes.fill(0, 0, used);
            if (!spare && keys.size && guest.run && !guest.run.scope?.closed)
            {
                spare = work;
            }
            else
            {
                work.dispose();
            }
        }
    };

    /** @param {string} name @param {boolean} encrypting */
    const cipherCall = (name, encrypting)=>({
        sig: `NTSTATUS ${name}(BCRYPT_KEY_HANDLE hKey, PUCHAR pbInput, ULONG cbInput, `
            + 'VOID *pPaddingInfo, PUCHAR pbIV, ULONG cbIV, PUCHAR pbOutput, ULONG cbOutput, '
            + 'ULONG *pcbResult, ULONG dwFlags)',
        /** @param {number[]} args */
        handler: args=>crypt(args, encrypting),
    });


    return {
        /**
         * FIPS mode is off, as on a machine whose policy does not set it. The
         * .NET runtime asks it before its first cryptographic type, and a
         * configuration that names one fails whole without it.
         */
        BCryptGetFipsAlgorithmMode: {
            sig: 'NTSTATUS BCryptGetFipsAlgorithmMode(BOOLEAN *pfEnabled)',
            /** @param {number[]} args */
            handler: ([enabled])=>{
                if (!enabled)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                guest.set8(enabled, 0);
                return STATUS_SUCCESS;
            },
        },

        /**
         * A handle for one of the generators; any other algorithm is
         * STATUS_NOT_FOUND, as from a machine whose providers lack it.
         */
        BCryptOpenAlgorithmProvider: {
            sig: 'NTSTATUS BCryptOpenAlgorithmProvider(BCRYPT_ALG_HANDLE *phAlgorithm, '
                + 'LPCWSTR pszAlgId, LPCWSTR pszImplementation, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([out, id, , flags])=>{
                if (!out || !id)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const name = guest.wstr(id, MAX_NAME * 2).toUpperCase();
                const hmac = (flags & BCRYPT_ALG_HANDLE_HMAC_FLAG) !== 0;
                const cipher = name === 'AES' && !hmac;
                if (!(RNG_ALGORITHMS.has(name) && !hmac) && !HASHES.has(name) && !cipher)
                {
                    return STATUS_NOT_FOUND;
                }
                const made = handle();
                algorithms.set(made, { name, hmac,
                    ...cipher ? { chaining: 'ChainingModeCBC' } : {} });
                guest.setPtr(out, made);
                return STATUS_SUCCESS;
            },
        },

        /**
         * Of a hash algorithm or a hash: its object's length, its digest's
         * length, its block's length and its name. With no buffer, the size it
         * needs; with too small a one, STATUS_BUFFER_TOO_SMALL; a property this
         * does not keep, STATUS_NOT_SUPPORTED.
         */
        BCryptGetProperty: {
            sig: 'NTSTATUS BCryptGetProperty(BCRYPT_HANDLE hObject, LPCWSTR pszProperty, '
                + 'PUCHAR pbOutput, ULONG cbOutput, ULONG *pcbResult, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([object, property, output, room, result])=>{
                const key = keys.get(object >>> 0);
                const name = algorithms.get(object >>> 0)?.name
                    ?? hashes.get(object >>> 0)?.algorithm ?? (key ? 'AES' : undefined);
                if (name === undefined)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!property || !result)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const which = guest.wstr(property, MAX_NAME * 2);
                const aes = name === 'AES';
                const hash = HASHES.has(name);
                if (!aes && !hash)
                {
                    return STATUS_NOT_SUPPORTED;
                }
                /** @type {number | string | null | undefined} */
                let value;
                switch (which)
                {
                    case 'ObjectLength': value = HASH_OBJECT_LENGTH; break;
                    case 'AlgorithmName': value = name; break;
                    case 'HashDigestLength': value = hash ? digestLength(name) : undefined; break;
                    case 'HashBlockLength': value = hash ? HASH_BLOCK : undefined; break;
                    case 'BlockLength': value = aes ? AES_BLOCK : undefined; break;
                    case 'ChainingMode':
                        value = aes ? key?.chaining ?? algorithms.get(object >>> 0)?.chaining
                            : undefined;
                        break;
                    case 'KeyLength': value = key ? key.secret.used * 8 : undefined; break;
                    case 'KeyLengths': value = aes ? null : undefined; break;
                }
                if (value === undefined)
                {
                    return STATUS_NOT_SUPPORTED;
                }
                const length = typeof value === 'string' ? (value.length + 1) * 2
                    : value === null ? 12 : 4;
                guest.set32(result, length);
                if (!output)
                {
                    return STATUS_SUCCESS;
                }
                if ((room >>> 0) < length)
                {
                    return STATUS_BUFFER_TOO_SMALL;
                }
                verifyGuestRange(guest, output, length, 'write');
                if (typeof value === 'string')
                {
                    guest.writeWide(output, value, value.length + 1);
                }
                else if (value === null)
                {
                    // BCRYPT_KEY_LENGTHS_STRUCT, in bits.
                    guest.set32(output, 128);
                    guest.set32(wholeAddress(output) + 4, 256);
                    guest.set32(wholeAddress(output) + 8, 64);
                }
                else
                {
                    guest.set32(output, value);
                }
                return STATUS_SUCCESS;
            },
        },

        /**
         * A hash of the algorithm, keyed by the secret when the algorithm was
         * opened for an HMAC. The caller's hash object is not used: the state
         * is kept here.
         */
        BCryptCreateHash: {
            sig: 'NTSTATUS BCryptCreateHash(BCRYPT_ALG_HANDLE hAlgorithm, '
                + 'BCRYPT_HASH_HANDLE *phHash, PUCHAR pbHashObject, ULONG cbHashObject, '
                + 'PUCHAR pbSecret, ULONG cbSecret, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([algorithm, out, , , secret, secretLength])=>{
                const opened = algorithms.get(algorithm >>> 0);
                if (!opened || !HASHES.has(opened.name))
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!out)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const digest = digestOf(opened.name);
                let outer = null;
                try
                {
                    if (opened.hmac)
                    {
                        outer = new SharedBlock(guest.run, HASH_BLOCK);
                        startHmac(opened.name, digest, secret, secretLength >>> 0, outer.bytes);
                    }
                    const made = handle();
                    guest.setPtr(out, made);
                    hashes.set(made, { algorithm: opened.name, digest, outer, finished: false });
                    return STATUS_SUCCESS;
                }
                catch (e){
                    outer?.release();
                    if (roomDenied(e))
                    {
                        return STATUS_NO_MEMORY;
                    }
                    throw e;
                }
            },
        },

        BCryptHashData: {
            sig: 'NTSTATUS BCryptHashData(BCRYPT_HASH_HANDLE hHash, PUCHAR pbInput, '
                + 'ULONG cbInput, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([hash, input, length])=>{
                const held = hashes.get(hash >>> 0);
                if (!held || held.finished)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if ((length >>> 0) > 0)
                {
                    guest.foldBytes(input, length >>> 0, feedDigest, held.digest);
                }
                return STATUS_SUCCESS;
            },
        },

        /**
         * The digest, into exactly its length - any other is
         * STATUS_INVALID_PARAMETER. The hash then takes no more data.
         */
        BCryptFinishHash: {
            sig: 'NTSTATUS BCryptFinishHash(BCRYPT_HASH_HANDLE hHash, PUCHAR pbOutput, '
                + 'ULONG cbOutput, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([hash, output, length])=>{
                const held = hashes.get(hash >>> 0);
                if (!held || held.finished)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if ((length >>> 0) !== digestLength(held.algorithm) || !output)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                let value = held.digest.digest();
                if (held.outer)
                {
                    const outer = digestOf(held.algorithm);
                    outer.update(held.outer.bytes);
                    outer.update(value);
                    value = outer.digest();
                }
                guest.setBytes(output, value);
                held.outer?.release();
                held.outer = null;
                held.finished = true;
                return STATUS_SUCCESS;
            },
        },

        /** A hash where this one stands, going on apart from it. */
        BCryptDuplicateHash: {
            sig: 'NTSTATUS BCryptDuplicateHash(BCRYPT_HASH_HANDLE hHash, '
                + 'BCRYPT_HASH_HANDLE *phNewHash, PUCHAR pbHashObject, ULONG cbHashObject, '
                + 'ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([hash, out])=>{
                const held = hashes.get(hash >>> 0);
                if (!held || held.finished)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!out)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const made = handle();
                const digest = held.digest.clone();
                guest.setPtr(out, made);
                hashes.set(made, { ...held, digest, outer: held.outer?.retain() ?? null });
                return STATUS_SUCCESS;
            },
        },

        /**
         * An AES algorithm's or key's chaining mode, CBC or ECB; another mode, or
         * another property, is STATUS_NOT_SUPPORTED.
         */
        BCryptSetProperty: {
            sig: 'NTSTATUS BCryptSetProperty(BCRYPT_HANDLE hObject, LPCWSTR pszProperty, '
                + 'PUCHAR pbInput, ULONG cbInput, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([object, property, input, length])=>{
                const target = keys.get(object >>> 0) ?? algorithms.get(object >>> 0);
                if (!target)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!property || !input)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (guest.wstr(property, MAX_NAME * 2) !== 'ChainingMode'
                    || target.chaining === undefined)
                {
                    return STATUS_NOT_SUPPORTED;
                }
                const mode = guest.text(input, true, length >>> 0, true)
                    .split('\0')[0];
                if (!CHAINING_MODES.has(mode))
                {
                    return STATUS_NOT_SUPPORTED;
                }
                target.chaining = mode;
                return STATUS_SUCCESS;
            },
        },

        /**
         * An AES key of a 16-, 24- or 32-byte secret, in the algorithm's chaining
         * mode; the caller's key object is not used, the state is kept here.
         */
        BCryptGenerateSymmetricKey: {
            sig: 'NTSTATUS BCryptGenerateSymmetricKey(BCRYPT_ALG_HANDLE hAlgorithm, '
                + 'BCRYPT_KEY_HANDLE *phKey, PUCHAR pbKeyObject, ULONG cbKeyObject, '
                + 'PUCHAR pbSecret, ULONG cbSecret, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([algorithm, out, , , secret, secretLength])=>{
                const opened = algorithms.get(algorithm >>> 0);
                if (!opened || opened.chaining === undefined)
                {
                    return STATUS_INVALID_HANDLE;
                }
                const length = secretLength;
                if (!out || !secret
                    || (length !== 16 && length !== 24 && length !== 32))
                {
                    return STATUS_INVALID_PARAMETER;
                }
                return storeKey(out, secret, length, opened.chaining);
            },
        },

        BCryptDuplicateKey: {
            sig: 'NTSTATUS BCryptDuplicateKey(BCRYPT_KEY_HANDLE hKey, '
                + 'BCRYPT_KEY_HANDLE *phNewKey, PUCHAR pbKeyObject, ULONG cbKeyObject, '
                + 'ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([key, out])=>{
                const held = keys.get(key >>> 0);
                if (!held)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!out)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const made = handle();
                guest.setPtr(out, made);
                keys.set(made, { ...held, secret: held.secret.retain() });
                return STATUS_SUCCESS;
            },
        },

        BCryptEncrypt: cipherCall('BCryptEncrypt', true),
        BCryptDecrypt: cipherCall('BCryptDecrypt', false),

        /**
         * An AES key from a BCRYPT_KEY_DATA_BLOB: its header (the magic 'KDBM',
         * version 1, the key's length) and the key. Another blob type is not
         * supported; a wrapped import (hImportKey) is not either.
         */
        BCryptImportKey: {
            sig: 'NTSTATUS BCryptImportKey(BCRYPT_ALG_HANDLE hAlgorithm, '
                + 'BCRYPT_KEY_HANDLE hImportKey, LPCWSTR pszBlobType, BCRYPT_KEY_HANDLE *phKey, '
                + 'PUCHAR pbKeyObject, ULONG cbKeyObject, PUCHAR pbInput, ULONG cbInput, '
                + 'ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([algorithm, wrapping, type, out, , , input, inputLength])=>{
                const opened = algorithms.get(algorithm >>> 0);
                if (!opened || opened.chaining === undefined)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!out || !input
                    || !type)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (wrapping !== 0 || guest.wstr(type, MAX_NAME * 2) !== KEY_DATA_BLOB)
                {
                    return STATUS_NOT_SUPPORTED;
                }
                const length = inputLength;
                if (length < KEY_DATA_BLOB_HEADER)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const size = guest.u32(input + 8);
                if (guest.u32(input) !== KEY_DATA_BLOB_MAGIC || guest.u32(input + 4) !== 1
                    || KEY_DATA_BLOB_HEADER + size > length || ![16, 24, 32].includes(size))
                {
                    return STATUS_INVALID_PARAMETER;
                }
                return storeKey(out, input + KEY_DATA_BLOB_HEADER, size, opened.chaining);
            },
        },

        /** An AES key as a BCRYPT_KEY_DATA_BLOB; with no buffer, its size. */
        BCryptExportKey: {
            sig: 'NTSTATUS BCryptExportKey(BCRYPT_KEY_HANDLE hKey, BCRYPT_KEY_HANDLE hExportKey, '
                + 'LPCWSTR pszBlobType, PUCHAR pbOutput, ULONG cbOutput, ULONG *pcbResult, '
                + 'ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([key, wrapping, type, output, room, result])=>{
                const held = keys.get(key >>> 0);
                if (!held)
                {
                    return STATUS_INVALID_HANDLE;
                }
                if (!type || !result)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (wrapping !== 0 || guest.wstr(type, MAX_NAME * 2) !== KEY_DATA_BLOB)
                {
                    return STATUS_NOT_SUPPORTED;
                }
                const bytes = held.secret.result();
                const length = KEY_DATA_BLOB_HEADER + bytes.length;
                guest.set32(result, length);
                if (!output)
                {
                    return STATUS_SUCCESS;
                }
                if ((room >>> 0) < length)
                {
                    return STATUS_BUFFER_TOO_SMALL;
                }
                verifyGuestRange(guest, output, length, 'write');
                guest.set32(output, KEY_DATA_BLOB_MAGIC);
                guest.set32(output + 4, 1);
                guest.set32(output + 8, bytes.length);
                guest.setBytes(output + KEY_DATA_BLOB_HEADER, bytes);
                return STATUS_SUCCESS;
            },
        },

        // The key pairs and the agreements made of them (ECDH, RSA): no such
        // algorithm opens here (BCryptOpenAlgorithmProvider answers NOT_FOUND), so
        // no handle these are given is one, as on a machine whose providers lack them.
        ...Object.fromEntries([
            'NTSTATUS BCryptGenerateKeyPair(BCRYPT_ALG_HANDLE hAlgorithm, '
                + 'BCRYPT_KEY_HANDLE *phKey, ULONG dwLength, ULONG dwFlags)',
            'NTSTATUS BCryptFinalizeKeyPair(BCRYPT_KEY_HANDLE hKey, ULONG dwFlags)',
            'NTSTATUS BCryptImportKeyPair(BCRYPT_ALG_HANDLE hAlgorithm, '
                + 'BCRYPT_KEY_HANDLE hImportKey, LPCWSTR pszBlobType, BCRYPT_KEY_HANDLE *phKey, '
                + 'PUCHAR pbInput, ULONG cbInput, ULONG dwFlags)',
            'NTSTATUS BCryptSecretAgreement(BCRYPT_KEY_HANDLE hPrivKey, '
                + 'BCRYPT_KEY_HANDLE hPubKey, BCRYPT_SECRET_HANDLE *phAgreedSecret, '
                + 'ULONG dwFlags)',
            'NTSTATUS BCryptDeriveKey(BCRYPT_SECRET_HANDLE hSharedSecret, LPCWSTR pwszKDF, '
                + 'BCryptBufferDesc *pParameterList, PUCHAR pbDerivedKey, ULONG cbDerivedKey, '
                + 'ULONG *pcbResult, ULONG dwFlags)',
            'NTSTATUS BCryptDestroySecret(BCRYPT_SECRET_HANDLE hSecret)',
        ].map(sig=>[partsOf(sig).name, { sig, handler: ()=>STATUS_INVALID_HANDLE }])),

        BCryptDestroyKey: {
            sig: 'NTSTATUS BCryptDestroyKey(BCRYPT_KEY_HANDLE hKey)',
            /** @param {number[]} args */
            handler: ([key])=>{
                const held = keys.get(key >>> 0);
                if (!held)
                {
                    return STATUS_INVALID_HANDLE;
                }
                keys.delete(key >>> 0);
                if (!keys.size)
                {
                    spare?.dispose();
                    spare = null;
                }
                held.secret.release();
                return STATUS_SUCCESS;
            },
        },

        BCryptDestroyHash: {
            sig: 'NTSTATUS BCryptDestroyHash(BCRYPT_HASH_HANDLE hHash)',
            /** @param {number[]} args */
            handler: ([hash])=>{
                const held = hashes.get(hash >>> 0);
                if (!held)
                {
                    return STATUS_INVALID_HANDLE;
                }
                hashes.delete(hash >>> 0);
                held.outer?.release();
                return STATUS_SUCCESS;
            },
        },

        BCryptCloseAlgorithmProvider: {
            sig: 'NTSTATUS BCryptCloseAlgorithmProvider(BCRYPT_ALG_HANDLE hAlgorithm, '
                + 'ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([algorithm])=>(algorithms.delete(algorithm >>> 0)
                ? STATUS_SUCCESS : STATUS_INVALID_HANDLE),
        },

        /**
         * The buffer filled from the system's generator: named by the flag
         * with no handle, or by an RNG handle -- an opened one or Windows 10's
         * pseudo-handle -- without it. The flag with a handle is
         * STATUS_INVALID_PARAMETER, as the flag's contract has it; neither,
         * or a handle that is not an RNG's, is STATUS_INVALID_HANDLE; no
         * buffer is STATUS_INVALID_PARAMETER even for no bytes, as Wine's
         * conformance tests have it.
         */
        BCryptGenRandom: {
            sig: 'NTSTATUS BCryptGenRandom(BCRYPT_ALG_HANDLE hAlgorithm, PUCHAR pbBuffer, '
                + 'ULONG cbBuffer, ULONG dwFlags)',
            /** @param {number[]} args */
            handler: ([generator, buffer, count, flags])=>{
                const system = (flags & BCRYPT_USE_SYSTEM_PREFERRED_RNG) !== 0;
                const named = (generator >>> 0) === BCRYPT_RNG_ALG_HANDLE
                    || RNG_ALGORITHMS.has(algorithms.get(generator >>> 0)?.name ?? '');
                if (system ? generator !== 0 : !named)
                {
                    return system ? STATUS_INVALID_PARAMETER : STATUS_INVALID_HANDLE;
                }
                if (!buffer)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (!count)
                {
                    return STATUS_SUCCESS;
                }
                fillRandom(host, buffer, count >>> 0);
                return STATUS_SUCCESS;
            },
        },
    };
}

/**
 * bcryptprimitives.dll: ProcessPrng, the per-process generator Windows 10's
 * own RNG calls rest on and a browser imports by name for its random bytes.
 * It cannot fail; it answers TRUE for any count, none included.
 *
 * @param {BcryptHost} host
 */
export function createBcryptPrimitivesFunctions(host){
    return {
        ProcessPrng: {
            sig: 'BOOL ProcessPrng(PBYTE pbData, SIZE_T cbData)',
            /** @param {number[]} args */
            handler: ([buffer, count])=>{
                fillRandom(host, buffer, count >>> 0);
                return 1;
            },
        },
    };
}
