/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { guestOver } from '../common/guest.fixture.js';
import { createCryptoFunctions } from './crypto.js';
import { createRegistryFunctions } from './functions.js';
import { createNamedSecurityFunctions } from './named-security.js';
import { createPerfFunctions } from './perf.js';
import { createHive } from './registry.js';
import { createRegistryService } from './registry-service.js';
import { createTokenFunctions } from './tokens.js';

const BASE = 2 ** 32;
const [NAME, SID, OUT, HEAP] = [0x100, 0x200, 0x400, 0x4000].map(at=>BASE + at);
const HKEY_LOCAL_MACHINE = 0x80000002;
const [SE_FILE_OBJECT, OWNER, DACL] = [1, 1, 4];
const [PROV_RSA_FULL, CRYPT_VERIFYCONTEXT] = [1, 0xf0000000];

test('a pointer or a handle handed to a 64-bit program is written whole', ()=>{
    // The program's variable held something: a dword written over it leaves the upper half,
    // and what the program goes on with is another address.
    const bytes = new Uint8Array(0x8000);
    const guest = guestOver(bytes, 8, [], 0, BASE);
    let heap = HEAP;
    const host = /** @type {any} */ ({
        guest, setLastError: ()=>{}, divergence: ()=>{}, security: new Map(),
        hive: createRegistryService(createHive()), handles: { open: ()=>4 },
        allocate: (/** @type {number} */ length)=>{
            heap += length + 15 & ~15;
            return heap - (length + 15 & ~15);
        },
        files: { stat: ()=>({ exists: true, isDirectory: false, size: 1 }) },
    });
    const fns = /** @type {any} */ ({ ...createRegistryFunctions(host),
        ...createTokenFunctions(host), ...createPerfFunctions(host),
        ...createCryptoFunctions(host), ...createNamedSecurityFunctions(host) });
    guest.setBytes(SID, Uint8Array.of(1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0));
    /** What a call leaves in the variable. @param {string} name @param {number[]} args */
    const handed = (name, ...args)=>{
        guest.fill(OUT, 0xcc, 16);
        const answer = fns[name].handler(args);
        assert.equal(answer, /^(Perf|Reg|GetNamed)/.test(name) ? 0 : 1, `${name} succeeds`);
        const at = guest.ptr(OUT);
        assert.ok(at >= HEAP && at < heap, `${name}: ${at.toString(16)}`);
        return at;
    };
    const text = (/** @type {string} */ value)=>{
        guest.writeAnsi(NAME, value);
        return NAME;
    };
    assert.equal(guest.cstr(handed('ConvertSidToStringSidA', SID, OUT), 32), 'S-1-5-18');
    assert.equal(guest.u8(handed('ConvertStringSidToSidA', text('S-1-5-18'), OUT)), 1);
    assert.equal(guest.u8(handed('ConvertStringSecurityDescriptorToSecurityDescriptorA',
        text('O:SY'), 1, OUT, 0)), 1);
    assert.equal(guest.u8(handed('AllocateAndInitializeSid', SID + 2, 1, 18, 0, 0, 0, 0, 0, 0, 0,
        OUT)), 1);
    for (const [information, place] of /** @type {const} */ ([[OWNER, 0], [DACL, 2]]))
    {
        const outs = [0, 0, 0, 0];
        outs[place] = OUT;
        handed('GetNamedSecurityInfoA', text('C:\\windows\\win.ini'), SE_FILE_OBJECT, information,
            ...outs, OUT + 8);
    }
    handed('PerfStartProvider', SID, 0, OUT);
    handed('CryptAcquireContextA', OUT, 0, 0, PROV_RSA_FULL, CRYPT_VERIFYCONTEXT);

    // PERF_PROVIDER_CONTEXT: two dwords and four pointers, and it says its size.
    guest.set32(NAME, 40);
    handed('PerfStartProviderEx', SID, NAME, OUT);
    guest.set32(NAME, 24);
    assert.equal(fns.PerfStartProviderEx.handler([SID, NAME, OUT]), 87, 'a 32-bit one');

    guest.fill(OUT, 0xcc, 8);
    assert.equal(fns.RegConnectRegistryA.handler([0, HKEY_LOCAL_MACHINE, OUT]), 0);
    assert.equal(guest.ptr(OUT) % BASE, HKEY_LOCAL_MACHINE);
    assert.notEqual(guest.u32(OUT + 4), 0xcccccccc);
});
