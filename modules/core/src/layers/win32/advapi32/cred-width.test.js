/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { guestOver } from '../common/guest.fixture.js';
import { createCredFunctions } from './cred.js';

const [CRED_TYPE_GENERIC, CRED_TYPE_DOMAIN_PASSWORD, CRED_PERSIST_SESSION] = [1, 2, 1];
const UsernameTargetCredential = 2;

/** wincred.h's CREDENTIALA by hand, at either width: its size and each member's place. */
const LAYOUTS = /** @type {const} */ ([
    { width: 4, base: 0, size: 52, at: { flags: 0, type: 4, target: 8, comment: 12, written: 16,
        blobSize: 24, blob: 28, persist: 32, attributes: 40, alias: 44, user: 48 } },
    { width: 8, base: 2 ** 32, size: 80, at: { flags: 0, type: 4, target: 8, comment: 16,
        written: 24, blobSize: 32, blob: 40, persist: 48, attributes: 56, alias: 64, user: 72 } },
]);

for (const { width, base, size, at } of LAYOUTS)
{
    test(`credentials are kept and handed back in the program's structure, ${width * 8}-bit`, ()=>{
        const guest = guestOver(new Uint8Array(0x8000), width, [], 0, base);
        let heap = base + 0x4000;
        const fns = /** @type {any} */ (createCredFunctions(/** @type {any} */ ({ guest,
            setLastError: ()=>{}, now: ()=>[0x11223344, 0x55667788],
            allocate: (/** @type {number} */ length)=>{
                heap += length + 15 & ~15;
                return heap - (length + 15 & ~15);
            } })));
        const call = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            fns[name].handler(args);
        let text = base + 0x1000;
        const put = (/** @type {string} */ value)=>{
            const from = text;
            guest.writeAnsi(from, value);
            text += 0x40;
            return from;
        };
        const [credential, out, count] = [base + 0x100, base + 0x200, base + 0x210];
        const secret = base + 0x300;
        guest.setBytes(secret, Uint8Array.of(1, 2, 3, 4, 5));
        /** @param {string} target @param {number} type */
        const write = (target, type)=>{
            guest.fill(credential, 0, size);
            guest.set32(credential + at.type, type);
            guest.setPtr(credential + at.target, put(target));
            guest.setPtr(credential + at.comment, put('a note'));
            guest.set32(credential + at.blobSize, 5);
            guest.setPtr(credential + at.blob, secret);
            guest.set32(credential + at.persist, CRED_PERSIST_SESSION);
            guest.setPtr(credential + at.alias, put('another name'));
            guest.setPtr(credential + at.user, put('player'));
            assert.equal(call('CredWriteA', credential, 0), 1, target);
        };
        /** A credential handed out, as the program reads it. @param {number} from */
        const read = from=>{
            assert.equal(from % width, 0, 'on its boundary');
            const string = (/** @type {number} */ slot)=>guest.cstr(guest.ptr(from + slot), 0x40);
            return [string(at.target), guest.u32(from + at.type), string(at.comment),
                [guest.u32(from + at.written), guest.u32(from + at.written + 4)],
                [...guest.snapshot(guest.ptr(from + at.blob), guest.u32(from + at.blobSize))],
                guest.u32(from + at.persist), guest.ptr(from + at.attributes), string(at.alias),
                string(at.user)];
        };
        /** @param {string} target */
        const whole = target=>[target, CRED_TYPE_GENERIC, 'a note', [0x11223344, 0x55667788],
            [1, 2, 3, 4, 5], CRED_PERSIST_SESSION, 0, 'another name', 'player'];

        write('game/one', CRED_TYPE_GENERIC);
        write('game/second', CRED_TYPE_GENERIC);
        assert.equal(call('CredReadA', put('game/one'), CRED_TYPE_GENERIC, 0, out), 1);
        assert.deepEqual(read(guest.ptr(out)), whole('game/one'));

        assert.equal(call('CredEnumerateA', put('game/*'), 0, count, out), 1);
        assert.equal(guest.u32(count), 2);
        const list = guest.ptr(out);
        assert.deepEqual([0, 1].map(k=>read(guest.ptr(list + k * width))),
            [whole('game/one'), whole('game/second')]);

        // CREDENTIAL_TARGET_INFORMATION: TargetName, NetbiosServerName, DnsServerName, ...
        write('server.example', CRED_TYPE_DOMAIN_PASSWORD);
        const info = base + 0x380;
        guest.fill(info, 0, 0x40);
        guest.setPtr(info + 2 * width, put('server.example'));
        assert.equal(call('CredReadDomainCredentialsA', info, 0, count, out), 1);
        assert.equal(guest.cstr(guest.ptr(guest.ptr(guest.ptr(out)) + at.target), 0x40),
            'server.example');

        // USERNAME_TARGET_CREDENTIAL_INFO, one pointer, to text and back.
        const name = base + 0x400;
        guest.writeWide(name, 'Player');
        guest.setPtr(info, name);
        assert.equal(call('CredMarshalCredentialA', UsernameTargetCredential, info, out), 1);
        assert.equal(call('CredUnmarshalCredentialA', guest.ptr(out), count, out), 1);
        assert.equal(guest.wstr(guest.ptr(guest.ptr(out)), 0x40), 'Player');
    });
}
