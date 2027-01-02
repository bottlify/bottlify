/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, readIntoPieces } from '../common/guest.fixture.js';
import { createWintrustFunctions } from './functions.js';
import { certificates, NOW, SIGNED, signedCabinet } from './fixtures.test.js';
import { argBytesOf } from '../../../system/signature.js';
import { createSha1 } from '../crypto/digest.js';

const TRUST_E_NOSIGNATURE = 0x800b0100;
const TRUST_E_SUBJECT_FORM_UNKNOWN = 0x800b0003;
const TRUST_E_PROVIDER_UNKNOWN = 0x800b0001;
const CERT_E_CHAINING = 0x800b010a;
const CRYPT_E_FILE_ERROR = 0x80092003;
const ERROR_INVALID_PARAMETER = 87;
const INVALID_HANDLE_VALUE = 0xffffffff;

const WTD_UI_NONE = 2;
const WTD_CHOICE_FILE = 1;
const WTD_CHOICE_CATALOG = 2;
const WTD_STATEACTION_VERIFY = 1;
const WTD_STATEACTION_CLOSE = 2;
const WTD_HASH_ONLY_FLAG = 0x200;

/** {00AAC56B-CD44-11D0-8CC2-00C04FC295EE} */
const GENERIC_VERIFY_V2 = [0x6b, 0xc5, 0xaa, 0x00, 0x44, 0xcd, 0xd0, 0x11,
    0x8c, 0xc2, 0x00, 0xc0, 0x4f, 0xc2, 0x95, 0xee];

const chain = certificates();

/**
 * @param {{ roots?: (Uint8Array | string)[], crypt32?: (name: string, args: number[]) => number,
 *     pointerSize?: 4 | 8 }} [options]
 */
function machine(options = {}){
    const memory = new Uint8Array(4 << 20);
    const view = new DataView(memory.buffer);
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    /** The longest range read off the volume as one array, and how many were read. */
    const reads = { largest: 0, count: 0 };
    /** @type {Map<number, { type: string, object: any }>} */
    const handles = new Map();
    let nextHandle = 0x100;
    let lastError = 0;
    const divergences = /** @type {string[]} */ ([]);
    let heap = 0x8000;
    /** @type {number[]} */
    const freed = [];
    const fns = createWintrustFunctions({
        guest: guestOver(memory, options.pointerSize),
        setLastErrorFor: (_thread, code)=>{
            lastError = code;
        },
        callerThread: ()=>({ id: 1 }),
        files: /** @type {any} */ ({
            stat: (/** @type {string} */ path)=>(files.has(path.toLowerCase())
                ? { size: files.get(path.toLowerCase())?.length, isDirectory: false } : null),
            open: (/** @type {string} */ path)=>({ path: path.toLowerCase() }),
            /** @param {{ path: string }} node @param {number} offset @param {number} length */
            read(node, offset, length){
                reads.largest = Math.max(reads.largest, length);
                reads.count++;
                return /** @type {Uint8Array} */ (files.get(node.path)).slice(offset,
                    offset + length);
            },
            readInto: readIntoPieces(node=>/** @type {Uint8Array} */ (files.get(node.path))),
            close: ()=>{},
        }),
        fullPath: path=>path,
        handles: {
            open(type, object){
                handles.set(nextHandle, { type, object });
                return nextHandle++;
            },
            resolve: (handle, type)=>(handles.get(handle)?.type === type
                ? handles.get(handle)?.object : null),
            close: handle=>handles.delete(handle),
        },
        trustedRoots: ()=>options.roots,
        now: ()=>NOW,
        divergence: (_api, detail)=>divergences.push(detail),
        ...options.crypt32 ? {
            crypt32: options.crypt32,
            allocate: (/** @type {number} */ bytes)=>{
                const at = heap;
                heap += (bytes + 15) & ~15;
                memory.fill(0, at, at + bytes);
                return at;
            },
            free: (/** @type {number} */ at)=>freed.push(at),
        } : {},
    });

    const action = 0x100;
    memory.set(GENERIC_VERIFY_V2, action);
    const data = 0x200;
    const fileInfo = 0x300;
    const path = 0x400;

    /** @param {string} name @param {Uint8Array} bytes */
    const file = (name, bytes)=>files.set(name.toLowerCase(), bytes);

    /**
     * Fills in WINTRUST_DATA and WINTRUST_FILE_INFO for `name` and calls.
     *
     * @param {string | null} name
     * @param {{ state?: number, flags?: number, choice?: number, size?: number }} [how]
     */
    const verify = (name, how = {})=>{
        memory.fill(0, data, data + 80);
        // WINTRUST_DATA: a dword, two pointers, three dwords, the file's, the state's.
        const word = options.pointerSize ?? 4;
        view.setUint32(data, how.size ?? (word === 8 ? 80 : 48), true);
        view.setUint32(data + 3 * word, WTD_UI_NONE, true);
        view.setUint32(data + 3 * word + 8, how.choice ?? WTD_CHOICE_FILE, true);
        view.setUint32(data + (word === 8 ? 40 : 24), fileInfo, true);
        view.setUint32(data + (word === 8 ? 48 : 28), how.state ?? 0, true);
        view.setUint32(data + (word === 8 ? 72 : 40), how.flags ?? 0, true);
        view.setUint32(fileInfo, 16, true);
        view.setUint32(fileInfo + word, name === null ? 0 : path, true);
        [...(name ?? ''), '\0'].forEach((ch, i)=>
            view.setUint16(path + i * 2, ch.charCodeAt(0), true));
        return fns.WinVerifyTrust.handler([INVALID_HANDLE_VALUE, action, data]);
    };

    return {
        fns, memory, view, file, verify, action, data, divergences, freed, reads, handles,
        lastError: ()=>lastError,
        setLastError: (/** @type {number} */ code)=>{
            lastError = code;
        },
        stateHandle: ()=>view.getUint32(data + 32, true),
        handleType: (/** @type {number} */ handle)=>handles.get(handle)?.type ?? null,
    };
}

test('a signed cabinet chaining to a configured root is trusted, and says so in the last error',
    ()=>{
        const m = machine({ roots: [chain.root] });
        m.file('C:\\DirectX\\signed.cab', signedCabinet());
        m.setLastError(0xdeadbeef);
        assert.equal(m.verify('C:\\DirectX\\signed.cab'), 0);
        assert.equal(m.lastError(), 0);
        assert.equal(argBytesOf(m.fns.WinVerifyTrust), 12);
    });

test('the default store holds Microsoft\'s root and nothing a test made', ()=>{
    const m = machine();
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab'), CERT_E_CHAINING);
    assert.equal(m.lastError(), CERT_E_CHAINING, 'the answer is the last error too');
});

test('a configured root may be base64, and one that is not a certificate is passed over', ()=>{
    const m = machine({
        roots: ['not base64 at all!', Buffer.from(chain.root).toString('base64')],
    });
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab'), 0);
    assert.equal(m.divergences.length, 1);
});

test('an empty file is a form no provider knows, an unsigned cabinet has no signature', ()=>{
    // Wine's wintrust tests, test_wintrust: the answer is also the last error.
    const m = machine({ roots: [chain.root] });
    m.file('C:\\empty', new Uint8Array(0));
    m.file('C:\\unsigned.cab', signedCabinet({ unsigned: true }));
    assert.equal(m.verify('C:\\empty'), TRUST_E_SUBJECT_FORM_UNKNOWN);
    assert.equal(m.lastError(), TRUST_E_SUBJECT_FORM_UNKNOWN);
    assert.equal(m.verify('C:\\unsigned.cab'), TRUST_E_NOSIGNATURE);
    assert.equal(m.lastError(), TRUST_E_NOSIGNATURE);
    assert.equal(m.verify('C:\\missing.cab'), CRYPT_E_FILE_ERROR);
});

test('a signed file past a mebibyte is judged as its headers, its signature and a streamed digest',
    async()=>{
        // Windows' SIPs read the headers and the signature and hash the rest
        // as a stream: a signed installer of hundreds of megabytes is judged
        // in a bottle smaller than it. Reading it whole was a copy its size.
        const m = machine({ roots: [chain.root] });
        const large = signedCabinet({ bodyBytes: (1 << 20) + 300 });
        m.file('C:\\large.cab', large);
        assert.equal(await m.verify('C:\\large.cab'), 0, 'trusted');
        assert.ok(m.reads.largest <= 64 << 10,
            `no range longer than the headers' window read whole (${m.reads.largest})`);

        // The catalog administrator hashes a file the same way.
        const plain = Uint8Array.from({ length: (1 << 20) + 300 }, (_, at)=>at * 31 & 0xff);
        m.file('C:\\large.bin', plain);
        m.reads.largest = 0;
        const FILE = 0x40;
        m.handles.set(FILE, { type: 'file', object: { path: 'c:\\large.bin' } });
        m.view.setUint32(0x500, 20, true);
        assert.equal(await m.fns.CryptCATAdminCalcHashFromFileHandle.handler([FILE, 0x500, 0x600,
            0]), 1);
        const digest = createSha1();
        digest.update(plain);
        assert.deepEqual([...m.memory.subarray(0x600, 0x614)], [...digest.digest()]);
        assert.ok(m.reads.largest <= 64 << 10, `streamed (${m.reads.largest})`);
    });

test('WTD_STATEACTION_VERIFY hands back state that WTD_STATEACTION_CLOSE frees', ()=>{
    // test_wintrust: the close answers S_OK and leaves the last error alone.
    const m = machine({ roots: [chain.root] });
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab', { state: WTD_STATEACTION_VERIFY }), 0);
    const state = m.stateHandle();
    assert.equal(m.handleType(state), 'wintrust-state');
    m.setLastError(0xdeadbeef);
    m.view.setUint32(m.data + 28, WTD_STATEACTION_CLOSE, true);
    assert.equal(m.fns.WinVerifyTrust.handler([INVALID_HANDLE_VALUE, m.action, m.data]), 0);
    assert.equal(m.lastError(), 0xdeadbeef);
    assert.equal(m.handleType(state), null);
    assert.equal(m.stateHandle(), 0);
    assert.equal(m.verify('C:\\signed.cab'), 0, 'the ignore action keeps no state');
    assert.equal(m.stateHandle(), 0);
});

test('WTD_HASH_ONLY_FLAG trusts an intact file without asking who signed it', ()=>{
    const m = machine({ roots: [] });
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab', { flags: WTD_HASH_ONLY_FLAG }), 0);
    assert.equal(m.verify('C:\\signed.cab'), CERT_E_CHAINING);
});

test('CryptCATOpen opens a catalog file and CryptCATClose closes it', ()=>{
    const m = machine();
    m.file('C:\\catalog.cat', new Uint8Array([1, 2, 3]));
    const name = 0x500;
    [...'C:\\catalog.cat', '\0'].forEach((ch, i)=>
        m.view.setUint16(name + i * 2, ch.charCodeAt(0), true));
    const handle = m.fns.CryptCATOpen.handler([name, 0, 0, 0, 0]);
    assert.notEqual(handle, 0);
    assert.equal(m.handleType(handle), 'wintrust-catalog');
    assert.equal(m.fns.CryptCATClose.handler([handle]), 1);
    assert.equal(m.handleType(handle), null, 'the handle is gone');

    [...'C:\\missing.cat', '\0'].forEach((ch, i)=>
        m.view.setUint16(name + i * 2, ch.charCodeAt(0), true));
    assert.equal(m.fns.CryptCATOpen.handler([name, 0, 0, 0, 0]), 0);
    assert.equal(m.lastError(), 2, 'ERROR_FILE_NOT_FOUND');
});

test('an unknown action, another subject form and missing arguments are refused', ()=>{
    const m = machine({ roots: [chain.root] });
    m.file('C:\\signed.cab', signedCabinet());
    m.memory[m.action] ^= 1;
    assert.equal(m.verify('C:\\signed.cab'), TRUST_E_PROVIDER_UNKNOWN);
    m.memory[m.action] ^= 1;
    assert.equal(m.verify('C:\\signed.cab', { choice: WTD_CHOICE_CATALOG }),
        TRUST_E_SUBJECT_FORM_UNKNOWN);
    assert.equal(m.verify(null), ERROR_INVALID_PARAMETER, 'no path');
    assert.equal(m.verify('C:\\signed.cab', { size: 12 }), ERROR_INVALID_PARAMETER);
    assert.equal(m.fns.WinVerifyTrust.handler([0, m.action, 0]), ERROR_INVALID_PARAMETER);
    assert.equal(m.fns.WinVerifyTrustEx.handler([0, m.action, 0]), ERROR_INVALID_PARAMETER);
});

test('WTHelperProvDataFromStateData has no provider data to hand back for a verification', ()=>{
    const m = machine({ roots: [chain.root] });
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab', { state: WTD_STATEACTION_VERIFY }), 0);
    const entry = m.fns.WTHelperProvDataFromStateData;
    assert.equal(argBytesOf(entry), 4);
    assert.equal(entry.handler([m.stateHandle()]), 0, 'no CRYPT_PROVIDER_DATA is laid out');
    assert.equal(entry.handler([m.stateHandle()]), 0);
    assert.equal(m.divergences.length, 1, 'said once');
    assert.equal(entry.handler([0]), 0);
    // What a program does next with that NULL: no signer, no certificate.
    assert.equal(m.fns.WTHelperGetProvSignerFromChain.handler([0, 0, 0, 0]), 0);
    assert.equal(m.fns.WTHelperGetProvCertFromChain.handler([0, 0]), 0);
});

test('WTHelperGetProvSignerFromChain and WTHelperGetProvCertFromChain index the arrays given', ()=>{
    // CRYPT_PROVIDER_DATA at 0x1000 with two signers of 44 bytes at 0x2000;
    // the second has three countersigners at 0x3000 and the first a chain of
    // two 60-byte certificates at 0x4000.
    const m = machine();
    const data = 0x1000;
    const signers = 0x2000;
    m.view.setUint32(data + 64, 2, true);
    m.view.setUint32(data + 68, signers, true);
    m.view.setUint32(signers + 44 + 32, 3, true);
    m.view.setUint32(signers + 44 + 36, 0x3000, true);
    m.view.setUint32(signers + 12, 2, true);
    m.view.setUint32(signers + 16, 0x4000, true);
    const signer = m.fns.WTHelperGetProvSignerFromChain;
    const cert = m.fns.WTHelperGetProvCertFromChain;
    assert.deepEqual([argBytesOf(signer), argBytesOf(cert)], [16, 8]);
    assert.equal(signer.handler([data, 0, 0, 0]), signers);
    assert.equal(signer.handler([data, 1, 0, 7]), signers + 44, 'the index ignored unasked');
    assert.equal(signer.handler([data, 2, 0, 0]), 0, 'past the signers');
    assert.equal(signer.handler([data, 1, 1, 2]), 0x3000 + 2 * 44);
    assert.equal(signer.handler([data, 1, 1, 3]), 0, 'past the countersigners');
    assert.equal(signer.handler([data, 0, 1, 0]), 0, 'the first signer has none');
    assert.equal(cert.handler([signers, 1]), 0x4000 + 60);
    assert.equal(cert.handler([signers, 2]), 0, 'past the chain');
    assert.equal(cert.handler([signers + 44, 0]), 0, 'no chain');
    m.view.setUint32(data + 68, 0, true);
    assert.equal(signer.handler([data, 0, 0, 0]), 0, 'a count with no array');
});

test('a verification that keeps its state lays out the provider data a setup checks its'
    + ' publisher against: the signer, its certificates as contexts, the chain over them', ()=>{
    /** @type {string[]} */
    const called = [];
    /** @type {any} */
    let m = null;
    let builtAt = 0;
    const crypt32 = (/** @type {string} */ name, /** @type {number[]} */ args)=>{
        called.push(name);
        switch (name)
        {
            case 'CertOpenStore': return 0x7000;
            case 'CertAddEncodedCertificateToStore':
                m.view.setUint32(args[5], 0x7100 + called.filter(one=>one === name).length, true);
                return 1;
            case 'CertGetCertificateChain':
                builtAt = Number(m.view.getBigUint64(args[2], true) / 10000n - 11644473600000n);
                m.view.setUint32(args[7], 0x7200, true);
                return 1;
            default: return 1;
        }
    };
    m = machine({ roots: [chain.root], crypt32 });
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab', { state: WTD_STATEACTION_VERIFY }), 0);
    const provider = m.fns.WTHelperProvDataFromStateData.handler([m.stateHandle()]);
    assert.notEqual(provider, 0, 'CRYPT_PROVIDER_DATA is laid out');
    assert.equal(m.view.getUint32(provider, true), 136, 'its cbStruct');
    const signer = m.fns.WTHelperGetProvSignerFromChain.handler([provider, 0, 0, 0]);
    assert.notEqual(signer, 0);
    assert.equal(m.view.getUint32(signer + 40, true), 0x7200, 'pChainContext');
    // The publisher's certificate ran out a year after it signed, long before now.
    assert.equal(builtAt, SIGNED, 'the chain built at the timestamp\'s time, as the verdict is');
    const count = m.view.getUint32(signer + 12, true);
    assert.ok(count >= 2, 'from the signer\'s certificate to the root');
    assert.equal(m.view.getUint32(m.fns.WTHelperGetProvCertFromChain.handler([signer, 0]) + 4,
        true), 0x7101, 'the signer\'s own first');
    assert.equal(m.fns.WTHelperGetProvSignerFromChain.handler([provider, 1, 0, 0]), 0);

    m.view.setUint32(m.data + 28, WTD_STATEACTION_CLOSE, true);
    assert.equal(m.fns.WinVerifyTrust.handler([0, m.action, m.data]), 0);
    assert.equal(called.filter(one=>one === 'CertFreeCertificateContext').length, count);
    assert.ok(called.includes('CertFreeCertificateChain') && called.includes('CertCloseStore'),
        'and closing it gives everything back');
    assert.ok(m.freed.includes(provider));
});

test('in a 64-bit process the contexts and the chain crypt32 answers are read whole', ()=>{
    /** @type {number[]} */
    const freed = [];
    /** @type {any} */
    let m = null;
    let added = 0;
    const crypt32 = (/** @type {string} */ name, /** @type {number[]} */ args)=>{
        switch (name)
        {
            case 'CertOpenStore': return 0x7000;
            case 'CertAddEncodedCertificateToStore':
                m.view.setBigUint64(args[5], BigInt(2 ** 32 + 0x7100 + ++added), true);
                return 1;
            case 'CertGetCertificateChain':
                m.view.setBigUint64(args[7], BigInt(2 ** 32 + 0x7200), true);
                return 1;
            case 'CertFreeCertificateContext':
            case 'CertFreeCertificateChain':
                freed.push(args[0]);
                return 1;
            default: return 1;
        }
    };
    m = machine({ roots: [chain.root], crypt32, pointerSize: 8 });
    m.file('C:\\signed.cab', signedCabinet());
    assert.equal(m.verify('C:\\signed.cab', { state: WTD_STATEACTION_VERIFY }), 0);
    m.view.setUint32(m.data + 48, WTD_STATEACTION_CLOSE, true);
    assert.equal(m.fns.WinVerifyTrust.handler([0, m.action, m.data]), 0);
    assert.ok(added >= 2);
    assert.deepEqual(freed, [2 ** 32 + 0x7200,
        ...Array.from({ length: added }, (_, i)=>2 ** 32 + 0x7101 + i)]);
});
