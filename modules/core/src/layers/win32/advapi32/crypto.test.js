/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { processBytes } from '../../../system/byte-range.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { guestOver, splitGuestOver, testAtWidths } from '../common/guest.fixture.js';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createCryptoFunctions } from './crypto.js';
import { createHive } from './registry.js';
import { createRegistryService } from './registry-service.js';
import { IN_PLACE, externalGrowth } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { liesIn } from '../../../system/buffer-now.js';

/* The contract's numbers, restated here so a wrong constant in the module
 * cannot be hidden by the test importing it. */
const CALG_MD5 = 0x8003;
const CALG_SHA1 = 0x8004;
const CALG_SHA256 = 0x800c;
const CALG_RC4 = 0x6801;
const CALG_RSA_SIGN = 0x2400;

const HP_ALGID = 1;
const HP_HASHVAL = 2;
const HP_HASHSIZE = 4;

const PROV_RSA_FULL = 1;
const CRYPT_VERIFYCONTEXT = 0xf0000000;
const CRYPT_NEWKEYSET = 0x8;
const CRYPT_EXPORTABLE = 0x1;

const PUBLICKEYBLOB = 6;
const PLAINTEXTKEYBLOB = 8;
const RSA1_MAGIC = 0x31415352;

const NTE_BAD_KEY = 0x80090003;
const NTE_BAD_DATA = 0x80090005;
const NTE_BAD_SIGNATURE = 0x80090006;
const NTE_BAD_ALGID = 0x80090008;
const NTE_BAD_TYPE = 0x8009000a;
const NTE_BAD_HASH_STATE = 0x8009000c;
const NTE_BAD_KEYSET = 0x80090016;
const NTE_BAD_PROV_TYPE = 0x80090014;
const NTE_PROV_TYPE_NOT_DEF = 0x80090017;
const NTE_KEYSET_NOT_DEF = 0x80090019;
const NTE_PROV_TYPE_NO_MATCH = 0x8009001b;
const ERROR_MORE_DATA = 234;
const ERROR_INVALID_PARAMETER = 87;

/** A fixed 512-bit RSA key; the round trip m -> m^e -> ^d was checked. */
const RSA_N = BigInt('0x' + [
    'e199e4349acd0682cf3cab7eab7cc943fd1f83895aa9874049af199350622f48',
    'fd1870872808befeec05a167546c28e9653c4becf9f0eedb2733f9ea5da535e9',
].join(''));
const RSA_D = BigInt('0x' + [
    '18a701e673b20acf9988c62eb9db917cc1f8c31d6bd051acc740809975f3bcb9',
    'd7105f1dcd87cfc2cee213110d5208dc39d14d8308fd30f1b19477a35b851ad9',
].join(''));

/** The PKCS#1 v1.5 DigestInfo prefix for SHA-1, from the standard. */
const SHA1_PREFIX = [0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03,
    0x02, 0x1a, 0x05, 0x00, 0x04, 0x14];

/** @param {bigint} base @param {bigint} exp @param {bigint} mod */
function modPow(base, exp, mod){
    let r = 1n;
    let b = ((base % mod) + mod) % mod;
    let e = exp;
    while (e > 0n)
    {
        if ((e & 1n) === 1n)
        {
            r = (r * b) % mod;
        }
        e >>= 1n;
        b = (b * b) % mod;
    }
    return r;
}

/** @param {Uint8Array} bytes big-endian @returns {bigint} */
function beToBigInt(bytes){
    let v = 0n;
    for (const byte of bytes)
    {
        v = (v << 8n) | BigInt(byte);
    }
    return v;
}

/** @param {bigint} value @param {number} length @returns {Uint8Array} little-endian */
function bigIntToLe(value, length){
    const out = new Uint8Array(length);
    let v = value;
    for (let i = 0; i < length; i++)
    {
        out[i] = Number(v & 0xffn);
        v >>= 8n;
    }
    return out;
}

/** Addresses the fixtures use; nothing about them matters but that they differ. */
const OUT = 0x400;
const CONTAINER = 0x410;
const DATA = 0x500;
const BUFFER = 0x600;
const SIZE = 0x700;
const BLOB = 0x800;

/**
 * Guest memory as a flat array. `readMemory` hands back a view rather than a
 * copy, exactly as the real memory layer may, so the module has to copy what
 * it keeps.
 */
function setup(/** @type {Record<string, any>} */ extra = {}, /** @type {number[]} */ frames = []){
    const bytes = new Uint8Array(0x4000);
    const guest = frames.length ? splitGuestOver(bytes, 4, frames)
        : guestOver(bytes, extra.pointerSize);
    /** @type {{ lastError: number, divergences: { api: string, detail: string }[] }} */
    const state = { lastError: 0, divergences: [] };
    const fns = createCryptoFunctions({
        guest,
        /** @param {number} code */
        setLastError: code=>{
            state.lastError = code;
        },
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>{
            state.divergences.push({ api, detail });
        },
        ...extra,
    });

    /** @param {number} at @param {number} value */
    const putDword = (at, value)=>{
        for (let i = 0; i < 4; i++)
        {
            bytes[at + i] = (value >>> (i * 8)) & 0xff;
        }
    };
    /** @param {number} at */
    const getDword = at=>((bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)
        | (bytes[at + 3] << 24)) >>> 0);
    /** @param {number} at @param {Uint8Array} data */
    const putBytes = (at, data)=>bytes.set(data, at);
    /** @param {number} at @param {number} length */
    const getBytes = (at, length)=>bytes.slice(at, at + length);
    /** @param {number} at @param {string} text */
    const putAnsi = (at, text)=>{
        for (let i = 0; i < text.length; i++)
        {
            bytes[at + i] = text.charCodeAt(i) & 0xff;
        }
        bytes[at + text.length] = 0;
    };

    /** Acquires a verify-context provider and returns its handle. */
    const acquire = ()=>{
        assert.equal(fns.CryptAcquireContextA.handler(
            [OUT, 0, 0, PROV_RSA_FULL, CRYPT_VERIFYCONTEXT]), 1);
        return getDword(OUT);
    };

    /** @param {number} prov @param {number} algid @param {Uint8Array} data */
    const hashOf = (prov, algid, data)=>{
        assert.equal(fns.CryptCreateHash.handler([prov, algid, 0, 0, OUT]), 1);
        const hash = getDword(OUT);
        putBytes(DATA, data);
        assert.equal(fns.CryptHashData.handler([hash, DATA, data.length, 0]), 1);
        return hash;
    };

    /** @param {number} hash @returns {Uint8Array} the finalised value */
    const valueOf = hash=>{
        putDword(SIZE, 64);
        assert.equal(fns.CryptGetHashParam.handler([hash, HP_HASHVAL, BUFFER, SIZE, 0]), 1);
        return getBytes(BUFFER, getDword(SIZE));
    };

    return { fns, state, guest, bytes, putDword, getDword, putBytes, getBytes, putAnsi,
        acquire, hashOf, valueOf };
}

/** @param {Uint8Array} bytes */
const hex = bytes=>[...bytes].map(b=>b.toString(16).padStart(2, '0')).join('');

/** @param {string} text */
const ascii = text=>{
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++)
    {
        out[i] = text.charCodeAt(i) & 0xff;
    }
    return out;
};

test('MD5 answers the RFC 1321 vectors', ()=>{
    const { acquire, hashOf, valueOf } = setup();
    const prov = acquire();
    const vectors = [
        ['', 'd41d8cd98f00b204e9800998ecf8427e'],
        ['abc', '900150983cd24fb0d6963f7d28e17f72'],
        ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
        ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ];
    for (const [text, want] of vectors)
    {
        assert.equal(hex(valueOf(hashOf(prov, CALG_MD5, ascii(text)))), want, text);
    }
});

test('SHA-1 answers the FIPS 180 vectors', ()=>{
    const { acquire, hashOf, valueOf } = setup();
    const prov = acquire();
    const long = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq';
    const vectors = [
        ['abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
        [long, '84983e441c3bd26ebaae4aa1f95129e5e54670f1'],
    ];
    for (const [text, want] of vectors)
    {
        assert.equal(hex(valueOf(hashOf(prov, CALG_SHA1, ascii(text)))), want, text);
    }
});

test('SHA-256 answers the FIPS 180 vector', ()=>{
    const { acquire, hashOf, valueOf } = setup();
    const prov = acquire();
    assert.equal(hex(valueOf(hashOf(prov, CALG_SHA256, ascii('abc')))),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a hash fed in pieces matches one fed whole', ()=>{
    const { fns, acquire, valueOf, putBytes, getDword } = setup();
    const prov = acquire();
    const text = ascii('abcdefghij'.repeat(20)); // 200 bytes, past several blocks
    assert.equal(fns.CryptCreateHash.handler([prov, CALG_SHA1, 0, 0, OUT]), 1);
    const whole = getDword(OUT);
    putBytes(DATA, text);
    assert.equal(fns.CryptHashData.handler([whole, DATA, text.length, 0]), 1);
    const want = hex(valueOf(whole));

    assert.equal(fns.CryptCreateHash.handler([prov, CALG_SHA1, 0, 0, OUT]), 1);
    const pieces = getDword(OUT);
    // Chunks that straddle the 64-byte block boundary in awkward places.
    let at = 0;
    for (const size of [1, 7, 63, 64, 65])
    {
        const piece = text.subarray(at, at + size);
        putBytes(DATA, piece);
        assert.equal(fns.CryptHashData.handler([pieces, DATA, piece.length, 0]), 1);
        at += size;
    }
    assert.equal(hex(valueOf(pieces)), want);
});

test('reading HP_HASHVAL finalises the hash and later data is refused', ()=>{
    const { fns, state, acquire, hashOf, valueOf, putBytes } = setup();
    const prov = acquire();
    const hash = hashOf(prov, CALG_MD5, ascii('abc'));
    assert.equal(valueOf(hash).length, 16);
    putBytes(DATA, ascii('more'));
    assert.equal(fns.CryptHashData.handler([hash, DATA, 4, 0]), 0);
    assert.equal(state.lastError, NTE_BAD_HASH_STATE);
});

test('HP_HASHSIZE and HP_ALGID report the algorithm, an unknown one is refused', ()=>{
    const { fns, state, acquire, putDword, getDword } = setup();
    const prov = acquire();
    assert.equal(fns.CryptCreateHash.handler([prov, CALG_SHA256, 0, 0, OUT]), 1);
    const hash = getDword(OUT);
    putDword(SIZE, 4);
    assert.equal(fns.CryptGetHashParam.handler([hash, HP_HASHSIZE, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(BUFFER), 32);
    putDword(SIZE, 4);
    assert.equal(fns.CryptGetHashParam.handler([hash, HP_ALGID, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(BUFFER), CALG_SHA256);
    assert.equal(fns.CryptCreateHash.handler([prov, 0x8009, 0, 0, OUT]), 0);
    assert.equal(state.lastError, NTE_BAD_ALGID);
});

test('a short value buffer reports the size it needed', ()=>{
    const { fns, state, acquire, hashOf, putDword, getDword } = setup();
    const prov = acquire();
    const hash = hashOf(prov, CALG_SHA1, ascii('abc'));
    putDword(SIZE, 4);
    assert.equal(fns.CryptGetHashParam.handler([hash, HP_HASHVAL, BUFFER, SIZE, 0]), 0);
    assert.equal(state.lastError, ERROR_MORE_DATA);
    assert.equal(getDword(SIZE), 20);
});

test('an unknown container fails until it is created with CRYPT_NEWKEYSET', ()=>{
    const { fns, state, getDword, putAnsi } = setup();
    putAnsi(CONTAINER, 'InstallShield');
    assert.equal(fns.CryptAcquireContextA.handler([OUT, CONTAINER, 0, PROV_RSA_FULL, 0]), 0);
    assert.equal(state.lastError, NTE_BAD_KEYSET);
    assert.equal(fns.CryptAcquireContextA.handler(
        [OUT, CONTAINER, 0, PROV_RSA_FULL, CRYPT_NEWKEYSET]), 1);
    const created = getDword(OUT);
    // Now that it exists, acquiring it again without the flag succeeds.
    assert.equal(fns.CryptAcquireContextA.handler([OUT, CONTAINER, 0, PROV_RSA_FULL, 0]), 1);
    assert.equal(fns.CryptReleaseContext.handler([created, 0]), 1);
});

test('a provider type past the last there can be is refused', ()=>{
    const { fns, state } = setup();
    assert.equal(fns.CryptAcquireContextA.handler(
        [OUT, 0, 0, 1000, CRYPT_VERIFYCONTEXT]), 0);
    assert.equal(state.lastError, NTE_BAD_PROV_TYPE);
});

test('releasing a provider frees the hashes it handed out', ()=>{
    const { fns, state, acquire, hashOf, putBytes } = setup();
    const prov = acquire();
    const hash = hashOf(prov, CALG_MD5, ascii('abc'));
    assert.equal(fns.CryptReleaseContext.handler([prov, 0]), 1);
    putBytes(DATA, ascii('x'));
    assert.equal(fns.CryptHashData.handler([hash, DATA, 1, 0]), 0);
    assert.equal(state.lastError, ERROR_INVALID_PARAMETER);
});

test('a derived RC4 key encrypts and decrypts back to the plaintext', ()=>{
    const { fns, acquire, hashOf, putBytes, putDword, getDword, getBytes } = setup();
    const prov = acquire();
    const hash = hashOf(prov, CALG_MD5, ascii('secret seed'));
    // dwFlags top 16 bits name the key length; 128 bits for RC4.
    assert.equal(fns.CryptDeriveKey.handler([prov, CALG_RC4, hash, 128 << 16, OUT]), 1);
    const key = getDword(OUT);
    assert.equal(fns.CryptDestroyHash.handler([hash]), 1);
    const plain = ascii('attack at dawn');
    putBytes(BUFFER, plain);
    putDword(SIZE, plain.length);
    assert.equal(fns.CryptEncrypt.handler([key, 0, 1, 0, BUFFER, SIZE, 256]), 1);
    assert.equal(getDword(SIZE), plain.length);
    const cipher = getBytes(BUFFER, plain.length);
    assert.notEqual(hex(cipher), hex(plain));
    putBytes(BUFFER, cipher);
    putDword(SIZE, cipher.length);
    assert.equal(fns.CryptDecrypt.handler([key, 0, 1, 0, BUFFER, SIZE]), 1);
    assert.deepEqual(getBytes(BUFFER, cipher.length), plain);
});

test('a generated RC4 key round-trips and CryptGenRandom fills the buffer', ()=>{
    const { fns, acquire, putBytes, putDword, getDword, getBytes } = setup();
    const prov = acquire();
    assert.equal(fns.CryptGenKey.handler([prov, CALG_RC4, CRYPT_EXPORTABLE, OUT]), 1);
    const key = getDword(OUT);
    const plain = ascii('round trip me');
    putBytes(BUFFER, plain);
    putDword(SIZE, plain.length);
    assert.equal(fns.CryptEncrypt.handler([key, 0, 1, 0, BUFFER, SIZE, 256]), 1);
    const cipher = getBytes(BUFFER, plain.length);
    putBytes(BUFFER, cipher);
    putDword(SIZE, cipher.length);
    assert.equal(fns.CryptDecrypt.handler([key, 0, 1, 0, BUFFER, SIZE]), 1);
    assert.deepEqual(getBytes(BUFFER, cipher.length), plain);

    const zeros = new Uint8Array(32);
    putBytes(BUFFER, zeros);
    assert.equal(fns.CryptGenRandom.handler([prov, 32, BUFFER]), 1);
    assert.notEqual(hex(getBytes(BUFFER, 32)), hex(zeros));
    // A length the buffer does not have: drawn as it is written, the write
    // refused where the memory ends, never gigabytes drawn first.
    const { grown, error } = externalGrowth(()=>fns.CryptGenRandom.handler([prov, 0xdeadbeef,
        BUFFER]));
    assert.ok(error !== null, 'past the memory, the write refused');
    assert.ok(grown < IN_PLACE, `${grown} bytes grown`);
});

test('SystemFunction036 fills its buffer from the generator CryptGenRandom draws on', ()=>{
    // RtlGenRandom, which a C runtime's rand_s looks up by this name.
    const { fns, putBytes, getBytes } = setup();
    const zeros = new Uint8Array(32);
    putBytes(BUFFER, zeros);
    assert.equal(argBytesOf(fns.SystemFunction036), 8);
    assert.equal(fns.SystemFunction036.handler([BUFFER, 32]), 1);
    assert.notEqual(hex(getBytes(BUFFER, 32)), hex(zeros));
    assert.equal(fns.SystemFunction036.handler([BUFFER, 0]), 1, 'nothing asked for');
    assert.equal(fns.SystemFunction036.handler([0, 16]), 0, 'and nowhere to put it');
});

test('a plaintext key straddling a page survives reuse of the input after import', async()=>{
    const run = await trackedRun();
    const { fns, acquire, guest, putBytes, putDword, getDword, getBytes } = setup({}, [0x1000]);
    guest.run = run;
    const address = 0xff0;
    guest.view = ()=>assert.fail('the provider does not require a joined view');
    const { snapshot } = guest;
    guest.snapshot = (at, length, into)=>{
        assert.ok(into && liesIn(into, run.memory), 'read directly into the key owner');
        return snapshot(at, length, into);
    };
    const prov = acquire();
    const keyBytes = ascii('0123456789abcdef'); // a 128-bit RC4 key
    const blob = new Uint8Array(8 + 4 + keyBytes.length);
    blob[0] = PLAINTEXTKEYBLOB;
    blob[1] = 2;
    blob.set(new Uint8Array([CALG_RC4 & 0xff, (CALG_RC4 >>> 8) & 0xff, 0, 0]), 4);
    blob.set(new Uint8Array([keyBytes.length, 0, 0, 0]), 8);
    blob.set(keyBytes, 12);
    putBytes(address, blob);
    assert.equal(guest.contiguous(address + 12, keyBytes.length), null);
    assert.equal(fns.CryptImportKey.handler(
        [prov, address, blob.length, 0, CRYPT_EXPORTABLE, OUT]), 1);
    const original = getDword(OUT);
    guest.fill(address, 0, blob.length);
    assert.equal(fns.CryptDuplicateKey.handler([original, 0, 0, OUT]), 1);
    const key = getDword(OUT);
    assert.equal(run.count(), 1);
    assert.equal(fns.CryptDestroyKey.handler([original]), 1);
    assert.equal(run.count(), 1);

    putDword(SIZE, 0);
    assert.equal(fns.CryptExportKey.handler([key, 0, PLAINTEXTKEYBLOB, 0, 0, SIZE]), 1);
    const needed = getDword(SIZE);
    assert.equal(needed, blob.length);
    assert.equal(fns.CryptExportKey.handler([key, 0, PLAINTEXTKEYBLOB, 0, BUFFER, SIZE]), 1);
    assert.deepEqual(getBytes(BUFFER, needed), blob);
    assert.equal(fns.CryptReleaseContext.handler([prov, 0]), 1);
    run.close();
});

test('RC4 encrypts the caller\'s buffer in place to the published vector', ()=>{
    const { fns, acquire, putBytes, putDword, getDword, getBytes } = setup();
    const prov = acquire();
    const keyBytes = ascii('Secret');
    const blob = new Uint8Array(8 + 4 + keyBytes.length);
    blob[0] = PLAINTEXTKEYBLOB;
    blob[1] = 2;
    blob.set(new Uint8Array([CALG_RC4 & 0xff, (CALG_RC4 >>> 8) & 0xff, 0, 0]), 4);
    blob.set(new Uint8Array([keyBytes.length, 0, 0, 0]), 8);
    blob.set(keyBytes, 12);
    putBytes(BLOB, blob);
    assert.equal(fns.CryptImportKey.handler([prov, BLOB, blob.length, 0, 0, OUT]), 1);
    const key = getDword(OUT);
    const plain = ascii('Attack at dawn');
    putBytes(BUFFER, plain);
    putDword(SIZE, plain.length);
    assert.equal(fns.CryptEncrypt.handler([key, 0, 1, 0, BUFFER, SIZE, 256]), 1);
    assert.equal(hex(getBytes(BUFFER, plain.length)), '45a01f645fc35b383552544b9bf5');
});

test('an RSA public key verifies a real signature and rejects a tampered one', ()=>{
    let next = 0x3000;
    const { fns, guest, state, acquire, hashOf, valueOf, putBytes, getDword } = setup({
        allocate: (/** @type {number} */ size)=>(size === 20 ? 0x1ff8 : next += 8),
        free: ()=>{},
    }, [0x2000]);
    const prov = acquire();
    const message = ascii('verify me');
    const hash = hashOf(prov, CALG_SHA1, message);
    const digest = valueOf(hash);

    // The encoded message: 00 01 <0xff pad> 00 <DigestInfo> <hash>, 64 bytes.
    const em = new Uint8Array(64);
    em[0] = 0;
    em[1] = 1;
    const tLen = SHA1_PREFIX.length + digest.length;
    let at = 2;
    while (at < 64 - tLen - 1)
    {
        em[at++] = 0xff;
    }
    em[at++] = 0;
    for (const byte of SHA1_PREFIX)
    {
        em[at++] = byte;
    }
    em.set(digest, at);
    const signature = bigIntToLe(modPow(beToBigInt(em), RSA_D, RSA_N), 64);

    // Import the public key as a PUBLICKEYBLOB: header, RSAPUBKEY, LE modulus.
    const modulus = bigIntToLe(RSA_N, 64);
    const blob = new Uint8Array(8 + 12 + 64);
    blob[0] = PUBLICKEYBLOB;
    blob[1] = 2;
    blob.set(new Uint8Array([CALG_RSA_SIGN & 0xff, (CALG_RSA_SIGN >>> 8) & 0xff, 0, 0]), 4);
    blob.set(new Uint8Array([RSA1_MAGIC & 0xff, (RSA1_MAGIC >>> 8) & 0xff,
        (RSA1_MAGIC >>> 16) & 0xff, (RSA1_MAGIC >>> 24) & 0xff]), 8);
    blob.set(new Uint8Array([0, 2, 0, 0]), 12); // bitlen 512, little-endian
    blob.set(new Uint8Array([0x01, 0x00, 0x01, 0x00]), 16); // pubexp 65537
    blob.set(modulus, 20);
    putBytes(BLOB, blob);
    assert.equal(fns.CryptImportKey.handler([prov, BLOB, blob.length, 0, 0, OUT]), 1);
    const pub = getDword(OUT);

    putBytes(DATA, signature);
    assert.equal(fns.CryptVerifySignatureA.handler(
        [hash, DATA, 64, pub, 0, 0]), 1);
    assert.equal(fns.CryptVerifySignatureW.handler([hash, DATA, 64, pub, 0x1234, 0]), 1,
        'the wide form, its description not read');

    assert.equal(fns.CryptCreateHash.handler([prov, CALG_SHA1, 0, 0, OUT]), 1);
    const supplied = getDword(OUT);
    putBytes(BUFFER, digest);
    assert.equal(fns.CryptSetHashParam.handler([supplied, HP_HASHVAL, BUFFER, 0]), 1);
    assert.equal(guest.contiguous(0x1ff8, digest.length), null);
    guest.snapshot = ()=>assert.fail('compare the digest where the provider holds it');
    assert.equal(fns.CryptVerifySignatureA.handler([supplied, DATA, 64, pub, 0, 0]), 1);

    const tampered = signature.slice();
    tampered[10] ^= 0xff;
    putBytes(DATA, tampered);
    assert.equal(fns.CryptVerifySignatureA.handler([hash, DATA, 64, pub, 0, 0]), 0);
    assert.equal(state.lastError, NTE_BAD_SIGNATURE);
    assert.equal(fns.CryptVerifySignatureW.handler([hash, DATA, 64, pub, 0, 0]), 0);
    assert.equal(state.lastError, NTE_BAD_SIGNATURE);
    assert.equal(argBytesOf(fns.CryptVerifySignatureW), 24);
});

test('a public key blob exports back the way it was imported', ()=>{
    const { fns, acquire, putBytes, putDword, getDword, getBytes } = setup();
    const prov = acquire();
    const modulus = bigIntToLe(RSA_N, 64);
    const blob = new Uint8Array(8 + 12 + 64);
    blob[0] = PUBLICKEYBLOB;
    blob[1] = 2;
    blob.set(new Uint8Array([CALG_RSA_SIGN & 0xff, (CALG_RSA_SIGN >>> 8) & 0xff, 0, 0]), 4);
    blob.set(new Uint8Array([RSA1_MAGIC & 0xff, (RSA1_MAGIC >>> 8) & 0xff,
        (RSA1_MAGIC >>> 16) & 0xff, (RSA1_MAGIC >>> 24) & 0xff]), 8);
    blob.set(new Uint8Array([0, 2, 0, 0]), 12);
    blob.set(new Uint8Array([0x01, 0x00, 0x01, 0x00]), 16);
    blob.set(modulus, 20);
    putBytes(BLOB, blob);
    assert.equal(fns.CryptImportKey.handler([prov, BLOB, blob.length, 0, 0, OUT]), 1);
    const pub = getDword(OUT);
    putDword(SIZE, 0);
    assert.equal(fns.CryptExportKey.handler([pub, 0, PUBLICKEYBLOB, 0, 0, SIZE]), 1);
    assert.equal(getDword(SIZE), blob.length);
    putDword(SIZE, blob.length);
    assert.equal(fns.CryptExportKey.handler([pub, 0, PUBLICKEYBLOB, 0, BUFFER, SIZE]), 1);
    assert.deepEqual(getBytes(BUFFER, blob.length), blob);
});

test('signing without a private key fails, and a bad blob is refused', ()=>{
    const { fns, state, acquire, hashOf, putBytes, putDword } = setup();
    const prov = acquire();
    const hash = hashOf(prov, CALG_MD5, ascii('abc'));
    putBytes(BUFFER, new Uint8Array(64));
    putDword(SIZE, 64);
    assert.equal(fns.CryptSignHashA.handler([hash, 2, 0, 0, BUFFER, SIZE]), 0);
    assert.equal(state.lastError, NTE_BAD_KEY);
    state.lastError = 0;
    assert.equal(fns.CryptSignHashW.handler([hash, 2, 0, 0, BUFFER, SIZE]), 0);
    assert.equal(state.lastError, NTE_BAD_KEY, 'the wide form fails alike');
    assert.equal(fns.CryptSignHashW.handler([0x9999, 2, 0, 0, BUFFER, SIZE]), 0);
    assert.equal(state.lastError, ERROR_INVALID_PARAMETER);
    assert.equal(argBytesOf(fns.CryptSignHashW), 24);

    // An unknown blob type is refused outright.
    putBytes(BLOB, new Uint8Array([9, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    assert.equal(fns.CryptImportKey.handler([prov, BLOB, 12, 0, 0, OUT]), 0);
    assert.equal(state.lastError, NTE_BAD_TYPE);

    // A plaintext blob that claims more key bytes than it carries is bad data.
    putBytes(BLOB, new Uint8Array([PLAINTEXTKEYBLOB, 2, 0, 0,
        CALG_RC4 & 0xff, (CALG_RC4 >>> 8) & 0xff, 0, 0, 100, 0, 0, 0]));
    assert.equal(fns.CryptImportKey.handler([prov, BLOB, 12, 0, 0, OUT]), 0);
    assert.equal(state.lastError, NTE_BAD_DATA);
});

test('CryptGetUserKey finds no key pair in a container that never made one', ()=>{
    const { fns, state, acquire } = setup();
    const prov = acquire();
    assert.equal(fns.CryptGetUserKey.handler([prov, 1, 0x40]), 0);
    assert.equal(state.lastError, 0x8009000d, 'NTE_NO_KEY');
    assert.equal(fns.CryptGetUserKey.handler([prov, 7, 0x40]), 0);
    assert.equal(state.lastError, 0x80090003, 'NTE_BAD_KEY for a kind there is not');
    assert.equal(fns.CryptGetUserKey.handler([0x1234, 1, 0x40]), 0);
    assert.equal(state.lastError, ERROR_INVALID_PARAMETER, 'advapi32 refuses the handle');
});

test('a provider is acquired by its registered name and type, or the type\'s default', ()=>{
    const { fns, state, putAnsi, getDword, getBytes, putDword } = setup({
        hive: createRegistryService(createHive()) });
    const NAME = 0x800;
    putAnsi(NAME, 'Microsoft Enhanced Cryptographic Provider v1.0');
    assert.equal(fns.CryptAcquireContextA.handler([OUT, 0, NAME, 24, CRYPT_VERIFYCONTEXT]), 0);
    assert.equal(state.lastError, NTE_PROV_TYPE_NO_MATCH);
    putAnsi(NAME, 'No Such Provider');
    assert.equal(fns.CryptAcquireContextA.handler([OUT, 0, NAME, 1, CRYPT_VERIFYCONTEXT]), 0);
    assert.equal(state.lastError, NTE_KEYSET_NOT_DEF);
    assert.equal(fns.CryptAcquireContextA.handler([OUT, 0, 0, 999, CRYPT_VERIFYCONTEXT]), 0);
    assert.equal(state.lastError, NTE_PROV_TYPE_NOT_DEF);
    assert.equal(fns.CryptAcquireContextA.handler([OUT, 0, 0, 1, CRYPT_VERIFYCONTEXT]), 1);
    const prov = getDword(OUT);
    putDword(SIZE, 0x100);
    assert.equal(fns.CryptGetProvParam.handler([prov, 4, 0x900, SIZE, 0]), 1);
    assert.equal(String.fromCharCode(...getBytes(0x900, getDword(SIZE) - 1)),
        'Microsoft Strong Cryptographic Provider', 'the default of type 1');

    putDword(SIZE, 0x100);
    let count = 0;
    while (fns.CryptEnumProvidersA?.handler([count, 0, 0, 0x880, 0, SIZE]) === 1)
    {
        count++;
    }
    assert.equal(count, 9, 'XP\'s providers');
    assert.equal(state.lastError, 259, 'ERROR_NO_MORE_ITEMS');
});

test('a context lives until its last reference goes, and flags are refused after one goes', ()=>{
    const { fns, state, acquire } = setup();
    const prov = acquire();
    assert.equal(fns.CryptContextAddRef.handler([prov, 0, 0]), 1);
    assert.equal(fns.CryptReleaseContext.handler([prov, 0]), 1);
    assert.equal(fns.CryptReleaseContext.handler([prov, 1]), 0);
    assert.equal(state.lastError, 0x80090009, 'NTE_BAD_FLAGS, and released anyway');
    assert.equal(fns.CryptReleaseContext.handler([prov, 0]), 0);
    assert.equal(state.lastError, 87, 'gone');
    assert.equal(fns.CryptContextAddRef.handler([0, 0, 0]), 0);
    assert.equal(state.lastError, 87);
});

test('a session key answers its algorithm, length and permissions, and duplicates', ()=>{
    const { fns, acquire, getDword, putDword } = setup();
    const prov = acquire();
    assert.equal(fns.CryptGenKey.handler([prov, CALG_RC4, CRYPT_EXPORTABLE, OUT]), 1);
    const key = getDword(OUT);
    putDword(SIZE, 4);
    assert.equal(fns.CryptGetKeyParam.handler([key, 7, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(BUFFER), CALG_RC4);
    assert.equal(fns.CryptGetKeyParam.handler([key, 9, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(BUFFER), 128);
    assert.equal(fns.CryptGetKeyParam.handler([key, 6, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(BUFFER) & 4, 4, 'CRYPT_EXPORT: it was made exportable');
    assert.equal(fns.CryptDuplicateKey.handler([key, 0, 0, OUT]), 1);
    assert.notEqual(getDword(OUT), key);
    assert.equal(fns.CryptGetKeyParam.handler([getDword(OUT), 7, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(BUFFER), CALG_RC4);
});

test('RtlGenRandom checks the whole buffer before it draws a byte', ()=>{
    /** @type {number[]} */
    const asked = [];
    const { fns, state, guest } = setup({
        canWrite: (/** @type {number} */ at, /** @type {number} */ length)=>{
            asked.push(length);
            return at + length <= 0x4000;
        },
    });
    const { writeInto } = guest;
    let draws = 0;
    guest.writeInto = (at, length, make)=>{
        draws++;
        writeInto(at, length, make);
    };
    assert.equal(fns.SystemFunction036.handler([BUFFER, 0x7fffffff]), 0);
    assert.equal(draws, 0);
    assert.equal(state.lastError, 998, 'ERROR_NOACCESS');
    assert.deepEqual(asked, [0x7fffffff], 'one check, nothing drawn');
    assert.equal(fns.SystemFunction036.handler([BUFFER, 16]), 1);
    assert.equal(draws, 1, 'same bounded writer as CryptGenRandom');
});

test('a salt and a hash value set by the program are kept in the provider\'s heap, '
    + 'given back with their key and hash', async()=>{
    // The provider keeps them past the call, as Windows keeps a DLL's state in
    // the process's heap: no host buffer holds the program's bytes again.
    /** @type {Map<number, number>} */
    const blocks = new Map();
    let next = 0x3000;
    const run = await trackedRun();
    const { fns, guest, acquire, getDword, putDword, putBytes, getBytes, bytes } = setup({
        allocate: (/** @type {number} */ length)=>{
            const at = next;
            next += (length + 15) & ~15;
            blocks.set(at, length);
            return at;
        },
        free: (/** @type {number} */ at)=>void blocks.delete(at),
    });
    const prov = acquire();
    const before = blocks.size;
    assert.equal(fns.CryptGenKey.handler([prov, CALG_RC4, CRYPT_EXPORTABLE, OUT]), 1);
    const key = getDword(OUT);
    const salt = Uint8Array.from({ length: 11 }, (_, i)=>i + 1);
    putBytes(DATA, salt);
    assert.equal(fns.CryptSetKeyParam.handler([key, 2, DATA, 0]), 1, 'KP_SALT');
    const kept = [...blocks].filter(([at, length])=>length === 11 && at >= 0x3000);
    assert.equal(kept.length, 1, 'the salt in a block of the heap');
    assert.deepEqual([...bytes.subarray(kept[0][0], kept[0][0] + 11)], [...salt]);
    putBytes(DATA, new Uint8Array(11));
    putDword(SIZE, 11);
    assert.equal(fns.CryptGetKeyParam.handler([key, 2, BUFFER, SIZE, 0]), 1);
    assert.deepEqual([...getBytes(BUFFER, 11)], [...salt], 'read back from where it is kept');
    assert.equal(fns.CryptDestroyKey.handler([key]), 1);
    assert.equal(blocks.has(kept[0][0]), false, 'given back with its key');

    assert.equal(fns.CryptCreateHash.handler([prov, CALG_SHA1, 0, 0, OUT]), 1);
    const hash = getDword(OUT);
    const value = Uint8Array.from({ length: 20 }, (_, i)=>0xa0 + i);
    putBytes(DATA, value);
    assert.equal(fns.CryptSetHashParam.handler([hash, HP_HASHVAL, DATA, 0]), 1);
    const valueBlock = [...blocks].find(([, length])=>length === 20);
    assert.ok(valueBlock, 'the value in a block of the heap');
    putBytes(DATA, new Uint8Array(20));
    putDword(SIZE, 20);
    assert.equal(fns.CryptGetHashParam.handler([hash, HP_HASHVAL, BUFFER, SIZE, 0]), 1);
    assert.deepEqual([...getBytes(BUFFER, 20)], [...value]);
    guest.run = run;
    const { snapshot } = guest;
    guest.snapshot = (at, length, into)=>{
        assert.ok(into && liesIn(into, run.memory));
        return snapshot(at, length, into);
    };
    const derived = [16, 24].map(length=>{
        assert.equal(fns.CryptDeriveKey.handler(
            [prov, CALG_RC4, hash, (length * 8 << 16) | CRYPT_EXPORTABLE, OUT]), 1);
        return getDword(OUT);
    });
    assert.equal(fns.CryptDestroyHash.handler([hash]), 1);
    assert.equal(run.count(), 2, 'the two keys are live and the pad has been returned');
    assert.equal(blocks.has(valueBlock[0]), false, 'given back with its hash');
    bytes.fill(0, valueBlock[0], valueBlock[0] + value.length);
    const expanded = [0x36, 0x5c].flatMap(pad=>[...createHash('sha1')
        .update(Uint8Array.from({ length: 64 }, (_, at)=>pad ^ (value[at] ?? 0))).digest()]);
    const expected = [[...value.subarray(0, 16)], expanded.slice(0, 24)];
    for (const [index, handle] of derived.entries())
    {
        putDword(SIZE, 64);
        assert.equal(fns.CryptExportKey.handler([handle, 0, PLAINTEXTKEYBLOB, 0, BUFFER, SIZE]), 1);
        assert.deepEqual([...getBytes(BUFFER + 12, expected[index].length)], expected[index]);
        assert.equal(fns.CryptDestroyKey.handler([handle]), 1);
    }
    assert.equal(blocks.size, before, 'nothing left behind, the handle blocks too');
    run.close();
});

test('a refused session handle or output returns its unpublished block', async()=>{
    const run = await trackedRun();
    const process = processBytes(run);
    let next = 0x3000;
    let full = false;
    const freed = new Set();
    const { guest, fns, acquire, state, putDword, getDword } = setup({
        allocate: ()=>full ? 0 : next += 8,
        free: (/** @type {number} */ at)=>freed.add(at),
    });
    guest.run = process;
    const prov = acquire();
    putDword(BLOB, PLAINTEXTKEYBLOB | 2 << 8);
    putDword(BLOB + 4, CALG_RC4);
    putDword(BLOB + 8, 16);
    const args = [prov, BLOB, 28, 0, CRYPT_EXPORTABLE, OUT];
    full = true;
    assert.equal(fns.CryptImportKey.handler(args), 0);
    assert.equal(state.lastError, 0x8009000e);
    assert.equal(getDword(OUT), prov);
    assert.equal(run.count(), 0);

    full = false;
    const { setPtr } = guest;
    guest.setPtr = (at, value)=>{
        if (at === OUT)
        {
            throw new RangeError('output');
        }
        setPtr(at, value);
    };
    assert.throws(()=>fns.CryptImportKey.handler(args), /output/);
    assert.equal(run.count(), 0);
    assert.ok(freed.has(next));

    guest.setPtr = setPtr;
    assert.equal(fns.CryptImportKey.handler(args), 1);
    const key = getDword(OUT);
    assert.equal(fns.CryptDuplicateKey.handler([key, 0, 0, OUT]), 1);
    assert.equal(run.count(), 1);
    process.scope.close();
    assert.equal(run.count(), 0);
    assert.equal(fns.CryptImportKey.handler(args), 0);
    assert.equal(state.lastError, 0x8009000e);
    run.close();
});

testAtWidths('KP_SALT_EX is a CRYPT_DATA_BLOB: a count, then a pointer to the salt', pointerSize=>{
    const { fns, guest, acquire, getDword, putBytes, putDword, getBytes } = setup({
        pointerSize, allocate: ()=>0x3000, free: ()=>{} });
    assert.equal(fns.CryptGenKey.handler([acquire(), CALG_RC4, CRYPT_EXPORTABLE, OUT]), 1);
    const key = getDword(OUT);
    const salt = Uint8Array.from({ length: 5 }, (_, i)=>0x50 + i);
    putBytes(BLOB, new Uint8Array(24).fill(0xcc));
    putBytes(DATA, salt);
    putDword(BLOB, salt.length);
    guest.setPtr(BLOB + pointerSize, DATA);
    assert.equal(fns.CryptSetKeyParam.handler([key, 10, BLOB, 0]), 1);
    putDword(SIZE, 11);
    assert.equal(fns.CryptGetKeyParam.handler([key, 2, BUFFER, SIZE, 0]), 1);
    assert.equal(getDword(SIZE), salt.length);
    assert.deepEqual([...getBytes(BUFFER, salt.length)], [...salt]);
});
