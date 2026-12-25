/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * crypt32 in a 64-bit process whose memory lies past 4 GiB: every address
 * it is handed, reads out of a structure or hands back is whole there, and
 * one cut to its low dword reaches nothing. The structures are wincrypt.h's
 * at that width: a blob's pointer at 8, CERT_INFO's fields where
 * `certificateLayout(8)` has them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { certificateLayout } from './certificates.js';
import { der, makeCertificate, makeKey, makeSignedData, makeSignerInfo, OIDS }
    from '../crypto/pki.test.js';
import { LEAF, ROOT, STRANGER, setup } from './pki.fixtures.test.js';

const BASE = 2 ** 32 + 0x200000;
const { context: C, info: I } = certificateLayout(8);

/** A 64-bit machine past 4 GiB, and a context of `certificate` made on it. */
function wide(certificate = ROOT){
    const machine = setup({ pointerSize: 8, at: BASE });
    const { guest, call, put } = machine;
    /** A blob of `bytes`, its pointer at 8. @param {Uint8Array} bytes */
    const blob = bytes=>{
        const at = put(new Uint8Array(16));
        guest.set32(at, bytes.length);
        guest.setPtr(at + 8, put(bytes));
        return at;
    };
    const context = call('CertCreateCertificateContext', 1, put(certificate),
        certificate.length);
    return { ...machine, blob, context, info: guest.ptr(context + C.info) };
}

test('a context and the pointers it holds are whole', ()=>{
    const { guest, context, info } = wide();
    assert.ok(context > 2 ** 32, 'the context, past 4 GiB');
    assert.deepEqual(guest.snapshot(guest.ptr(context + C.encoded), guest.u32(context + C.length)),
        ROOT, 'pbCertEncoded');
    assert.ok(info > 2 ** 32, 'pCertInfo');
    assert.equal(guest.cstr(guest.ptr(info + I.signature)), '1.2.840.113549.1.1.11');
});

test('a context handed back through an out is written whole', ()=>{
    const { guest, call, put, out } = wide();
    const store = call('CertOpenStore', 2, 0, 0, 0, 0);
    const slot = out();
    guest.set32(slot + 4, 0xffffffff);
    assert.equal(call('CertAddEncodedCertificateToStore', store, 1, put(ROOT), ROOT.length, 4,
        slot), 1);
    const added = guest.ptr(slot);
    const held = call('CertEnumCertificatesInStore', store, 0);
    assert.ok(held > 2 ** 32);
    assert.equal(added, held, 'PCCERT_CONTEXT, eight bytes');
    assert.equal(call('CertFreeCertificateContext', added), 1);
    assert.equal(call('CertFreeCertificateContext', held), 1);
    assert.equal(call('CertCloseStore', store, 0), 1);
});

test('CERT_INFO is read at its 64-bit offsets, its extensions\' pointers whole', ()=>{
    const { guest, call, put, out, context, info } = wide();
    assert.equal(call('CertVerifyTimeValidity', 0, info), 0, 'NOW is in the validity');
    const early = put(new Uint8Array(8));
    guest.set64(early, (BigInt(Date.UTC(2026, 0, 1)) + 11644473600000n) * 10000n);
    assert.equal(call('CertVerifyTimeValidity', early, info), 0xffffffff, 'before notBefore');
    const usage = put(new Uint8Array(2));
    assert.equal(call('CertGetIntendedKeyUsage', 1, info, usage, 2), 1);
    assert.equal(guest.u8(usage), 0x04, 'keyCertSign, from the extension list');
    const list = guest.ptr(info + I.extensions);
    const found = call('CertFindExtension', put('2.5.29.15'), guest.u32(info + I.extensionCount),
        list);
    assert.ok(found >= list && found > 2 ** 32, 'the extension where it lies');
    const size = out();
    assert.equal(call('CertGetEnhancedKeyUsage', context, 0, 0, size), 1, 'the context found');
});

test('a find by CERT_INFO or by public key info reads it at the width', ()=>{
    const { call, put, info } = wide();
    const store = call('CertOpenStore', 2, 0, 0, 0, 0);
    assert.equal(call('CertAddEncodedCertificateToStore', store, 1, put(ROOT), ROOT.length, 4, 0),
        1);
    for (const [type, para] of [[11 << 16, info], [6 << 16, info + I.publicKey]])
    {
        const found = call('CertFindCertificateInStore', store, 1, 0, type, para, 0);
        assert.ok(found > 2 ** 32, `find type ${type >>> 16}`);
        call('CertFreeCertificateContext', found);
    }
    call('CertCloseStore', store, 0);
});

test('CryptHashPublicKeyInfo reads CERT_PUBLIC_KEY_INFO at the width', ()=>{
    /**
     * The SHA-1 of the root's key on a machine of either width.
     *
     * @param {Pick<ReturnType<typeof wide>, 'guest' | 'call' | 'put' | 'out' | 'context'>} m
     */
    const hash = ({ guest, call, put, out, context })=>{
        const shape = certificateLayout(guest.pointerSize);
        const info = guest.ptr(context + shape.context.info);
        const digest = put(new Uint8Array(20));
        const size = out();
        guest.set32(size, 20);
        assert.equal(call('CryptHashPublicKeyInfo', 0, 0, 0, 1, info + shape.info.publicKey,
            digest, size), 1);
        return guest.snapshot(digest, 20);
    };
    const narrow = setup();
    const context = narrow.call('CertCreateCertificateContext', 1, narrow.put(ROOT), ROOT.length);
    assert.deepEqual(hash(wide()), hash({ ...narrow, context }));
});

test('what CryptDecodeObjectEx allocates and where CertStrToName stopped are written whole', ()=>{
    const { guest, call, put, out, errors } = wide();
    const slot = out();
    guest.set32(slot + 4, 0xffffffff);
    const constraints = Uint8Array.of(0x30, 0x03, 0x01, 0x01, 0xff);
    assert.equal(call('CryptDecodeObjectEx', 1, 15, put(constraints), constraints.length,
        0x8000, 0, slot, 0), 1);
    assert.ok(guest.ptr(slot) > 2 ** 32, 'the block, eight bytes');
    assert.equal(guest.u32(guest.ptr(slot)), 1, 'fCA');
    const bad = put('CN=a, ZZ=b');
    const error = out();
    guest.set32(error + 4, 0xffffffff);
    assert.equal(call('CertStrToNameA', 1, bad, 3, 0, 0, out(), error), 0);
    assert.equal(guest.ptr(error), bad + 6, 'where it could not read on');
    assert.ok(errors.length > 0);
});

test('the chain asked for a usage reads CERT_CHAIN_PARA\'s usage at the width', ()=>{
    const { guest, call, put, out, context: leaf } = wide(LEAF);
    const list = put(new Uint8Array(8));
    // id-kp-codeSigning: what the server's certificate is not for.
    guest.setPtr(list, put('1.3.6.1.5.5.7.3.3'));
    const parameters = put(new Uint8Array(32));
    guest.set32(parameters, 32);
    // RequestedUsage at 8: its type, then on a pointer's boundary the count and the list.
    guest.set32(parameters + 16, 1);
    guest.setPtr(parameters + 24, list);
    const result = out();
    assert.equal(call('CertGetCertificateChain', 0, leaf, 0, 0, parameters, 0, 0, result), 1);
    assert.ok((guest.u32(guest.ptr(result) + 4) & 0x10) !== 0, 'IS_NOT_VALID_FOR_USAGE');
});

test('a message\'s blob, its signer\'s CERT_INFO and its context are at the width', ()=>{
    const key = makeKey();
    const certificate = makeCertificate({ subject: 'Signer', key, serial: 7 });
    const content = der.seq(der.oid('1.2.3'), der.octets(Uint8Array.of(1, 2, 3)));
    const signed = makeSignedData({ contentType: OIDS.data, content,
        certificates: [certificate],
        signers: [makeSignerInfo({ issuer: 'Signer', serial: 7, key, covered: content,
            attributes: [] }).encoded] });
    const { guest, call, put, out, blob } = wide();
    const outs = out();
    assert.equal(call('CryptQueryObject', 2, blob(signed), 1 << 8, 2, 0, 0, 0, 0, 0, outs, 0),
        1);
    const message = guest.ptr(outs);
    const size = out();
    assert.equal(call('CryptMsgGetParam', message, 7, 0, 0, size), 1);
    const info = put(new Uint8Array(guest.u32(size)));
    assert.equal(call('CryptMsgGetParam', message, 7, 0, info, size), 1);
    assert.deepEqual(guest.snapshot(guest.ptr(info + I.serial + 8), guest.u32(info + I.serial)),
        Uint8Array.of(7), 'the serial number, little-endian');
    assert.equal(guest.u8(guest.ptr(info + I.issuer + 8)), 0x30, 'the issuer\'s Name, its DER');
    const signer = out();
    assert.equal(call('CryptMsgGetAndVerifySigner', message, 0, 0, 0x2, signer, 0), 1,
        'CMSG_SIGNER_ONLY_FLAG');
    const found = guest.ptr(signer);
    assert.deepEqual(guest.snapshot(guest.ptr(found + C.encoded), guest.u32(found + C.length)),
        certificate, 'the signer\'s context, eight bytes');
});

test('a chain policy\'s extra parameters are found through a whole pointer', ()=>{
    const { guest, call, put, out, context } = wide(STRANGER);
    const parameters = put(new Uint8Array(32));
    guest.set32(parameters, 32);
    const result = out();
    assert.equal(call('CertGetCertificateChain', 0, context, 0, 0, parameters, 0, 0, result), 1);
    // SSL_EXTRA_CERT_CHAIN_POLICY_PARA: a server, an unknown CA excused.
    const extra = put(new Uint8Array(24));
    guest.set32(extra, 24);
    guest.set32(extra + 4, 2);
    guest.set32(extra + 8, 0x100);
    const policy = put(new Uint8Array(24));
    guest.set32(policy, 24);
    guest.setPtr(policy + 8, extra);
    const status = put(new Uint8Array(24));
    guest.set32(status + 4, 0xffffffff);
    assert.equal(call('CertVerifyCertificateChainPolicy', 4, guest.ptr(result), policy, status),
        1);
    assert.equal(guest.u32(status + 4), 0, 'the untrusted root excused');
    // The server's name, past the alignment of its pointer: not one this certificate is for.
    guest.setPtr(extra + 16, put(new Uint8Array(new Uint16Array([...'other.example\0']
        .map(c=>c.charCodeAt(0))).buffer)));
    assert.equal(call('CertVerifyCertificateChainPolicy', 4, guest.ptr(result), policy, status),
        1);
    assert.equal(guest.u32(status + 4), 0x800b010f, 'CERT_E_CN_NO_MATCH');
});
