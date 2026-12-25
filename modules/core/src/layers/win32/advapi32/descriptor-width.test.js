/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { guestOver } from '../common/guest.fixture.js';
import { createSecurityFunctions as createNativeFunctions } from '../ntdll/security.js';
import { createSecurityFunctions } from './security.js';
import { createTokenFunctions } from './tokens.js';

const [ACL_REVISION, READ] = [2, 0x1];
const [OWNER_DEFAULTED, DACL_PRESENT, SACL_PRESENT, SELF_RELATIVE] = [1, 4, 0x10, 0x8000];

/**
 * winnt.h's SECURITY_DESCRIPTOR by hand: Revision, Sbz1, Control, then Owner, Group, Sacl and
 * Dacl as pointers, each on its own boundary.
 */
const LAYOUTS = /** @type {const} */ ([
    { width: 4, base: 0, slots: [4, 8, 12, 16], size: 20 },
    { width: 8, base: 2 ** 32, slots: [8, 16, 24, 32], size: 40 },
]);

for (const { width, base, slots, size } of LAYOUTS)
{
    /** advapi32 and ntdll over one memory, where the program's lies. */
    const setup = ()=>{
        const bytes = new Uint8Array(0x8000);
        const guest = guestOver(bytes, width, [], 0, base);
        let [error, heap, next] = [0, base + 0x4000, 4];
        /** @type {Map<number, { type: string, object: any }>} */
        const table = new Map();
        const host = {
            guest,
            setLastError: (/** @type {number} */ code)=>{
                error = code;
            },
            allocate: (/** @type {number} */ length)=>{
                heap += length + 15 & ~15;
                return heap - (length + 15 & ~15);
            },
            handles: {
                open: (/** @type {string} */ type, /** @type {any} */ object)=>{
                    table.set(next += 4, { type, object });
                    return next;
                },
                resolve: (/** @type {number} */ handle, /** @type {string} */ type)=>{
                    const entry = table.get(handle);
                    assert.ok(entry && (!type || entry.type === type), 'a handle');
                    return entry.object;
                },
            },
        };
        const advapi32 = /** @type {any} */ ({ ...createTokenFunctions(/** @type {any} */ (host)),
            ...createSecurityFunctions(/** @type {any} */ (host)) });
        const ntdll = /** @type {any} */ (createNativeFunctions({ advapi32, guest,
            teb: ()=>base + 0x7000 }));
        /** @param {string} name @param {number[]} args */
        const call = (name, ...args)=>(advapi32[name] ?? ntdll[name]).handler(args);
        const [descriptor, owner, group, dacl, sacl, out, flag] =
            [0x100, 0x200, 0x240, 0x300, 0x400, 0x500, 0x540].map(at=>base + at);
        // S-1-5-32-544, the administrators, and S-1-5-18, the system.
        guest.setBytes(owner, Uint8Array.of(1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 32, 2, 0, 0));
        guest.setBytes(group, Uint8Array.of(1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0));
        assert.equal(call('InitializeAcl', dacl, 0x40, ACL_REVISION), 1);
        assert.equal(call('AddAccessAllowedAce', dacl, ACL_REVISION, READ, owner), 1);
        assert.equal(call('InitializeAcl', sacl, 0x20, ACL_REVISION), 1);
        const pointers = (/** @type {number} */ at)=>slots.map(slot=>guest.ptr(at + slot));
        return { guest, call, pointers, descriptor, owner, group, dacl, sacl, out, flag,
            error: ()=>error };
    };

    test(`an absolute descriptor is the program's own structure, ${width * 8}-bit`, ()=>{
        const { guest, call, pointers, descriptor, owner, group, dacl, sacl, out, flag } = setup();
        guest.fill(descriptor, 0xcc, size + 8);
        assert.equal(call('InitializeSecurityDescriptor', descriptor, 1), 1);
        assert.deepEqual([...guest.snapshot(descriptor, size)],
            [1, ...new Array(size - 1).fill(0)]);
        assert.equal(guest.u32(descriptor + size), 0xcccccccc, 'and nothing past it');
        assert.equal(call('SetSecurityDescriptorOwner', descriptor, owner, 1), 1);
        assert.equal(call('SetSecurityDescriptorGroup', descriptor, group, 0), 1);
        assert.equal(call('SetSecurityDescriptorSacl', descriptor, 1, sacl, 0), 1);
        assert.equal(call('SetSecurityDescriptorDacl', descriptor, 1, dacl, 0), 1);
        assert.deepEqual(pointers(descriptor), [owner, group, sacl, dacl]);
        assert.equal(guest.u16(descriptor + 2), OWNER_DEFAULTED | DACL_PRESENT | SACL_PRESENT);

        /** The pointer a getter hands out, over a dword that must go. @param {() => number} asked */
        const handed = asked=>{
            guest.fill(out, 0xcc, 8);
            const answer = asked();
            return [answer, guest.ptr(out)];
        };
        for (const [part, at] of /** @type {const} */ ([['Owner', owner], ['Group', group]]))
        {
            assert.deepEqual(handed(()=>call(`GetSecurityDescriptor${part}`, descriptor, out,
                flag)), [1, at], part);
            assert.deepEqual(handed(()=>call(`RtlGet${part}SecurityDescriptor`, descriptor, out,
                flag)), [0, at], `ntdll's ${part}`);
        }
        for (const [part, at] of /** @type {const} */ ([['Dacl', dacl], ['Sacl', sacl]]))
        {
            assert.deepEqual(handed(()=>call(`GetSecurityDescriptor${part}`, descriptor, flag,
                out, flag)), [1, at], part);
        }
        // What the program itself put in the structure counts as much.
        guest.setPtr(descriptor + slots[0], group);
        assert.deepEqual(handed(()=>call('GetSecurityDescriptorOwner', descriptor, out, flag)),
            [1, group]);
    });

    test(`a descriptor made self-relative and absolute again, ${width * 8}-bit`, ()=>{
        const { guest, call, pointers, descriptor, owner, group, dacl, sacl, out, flag } = setup();
        call('InitializeSecurityDescriptor', descriptor, 1);
        call('SetSecurityDescriptorOwner', descriptor, owner, 0);
        call('SetSecurityDescriptorGroup', descriptor, group, 0);
        call('SetSecurityDescriptorSacl', descriptor, 1, sacl, 0);
        call('SetSecurityDescriptorDacl', descriptor, 1, dacl, 0);
        // The self-relative form is offsets, twenty bytes and the parts at either width.
        const relative = descriptor + 0x1000;
        const held = 16 + 12 + 0x40 + 0x20;
        // "The length of the SECURITY_DESCRIPTOR structure", the least of it
        // SECURITY_DESCRIPTOR_MIN_LENGTH (Microsoft's page): an absolute one's has pointers.
        assert.equal(call('GetSecurityDescriptorLength', descriptor),
            (width === 8 ? 40 : 20) + held);
        guest.set32(flag, 0);
        assert.equal(call('MakeSelfRelativeSD', descriptor, relative, flag), 0);
        assert.equal(guest.u32(flag), 20 + held, 'the room it asks for is the form\'s it makes');
        guest.set32(flag, 0x200);
        assert.equal(call('MakeSelfRelativeSD', descriptor, relative, flag), 1);
        assert.equal(guest.u16(relative + 2), SELF_RELATIVE | DACL_PRESENT | SACL_PRESENT);
        for (const [name, slot, from, bytes] of /** @type {const} */ ([['owner', 4, owner, 16],
            ['group', 8, group, 12], ['sacl', 12, sacl, 0x20], ['dacl', 16, dacl, 0x40]]))
        {
            assert.deepEqual(guest.snapshot(relative + guest.u32(relative + slot), bytes),
                guest.snapshot(from, bytes), name);
        }
        assert.equal(call('GetSecurityDescriptorOwner', relative, out, flag), 1);
        assert.equal(guest.ptr(out), relative + guest.u32(relative + 4));

        const absolute = descriptor + 0x2000;
        const [parts, sizes] = [[1, 2, 3, 4].map(k=>absolute + k * 0x80),
            [0, 1, 2, 3, 4].map(k=>out + 0x100 + k * 4)];
        sizes.forEach(at=>guest.set32(at, 0));
        assert.equal(call('MakeAbsoluteSD', relative, absolute, sizes[0], parts[0], sizes[1],
            parts[1], sizes[2], parts[2], sizes[3], parts[3], sizes[4]), 0);
        assert.deepEqual(sizes.map(at=>guest.u32(at)), [size, 0x40, 0x20, 16, 12]);
        assert.equal(call('MakeAbsoluteSD', relative, absolute, sizes[0], parts[0], sizes[1],
            parts[1], sizes[2], parts[2], sizes[3], parts[3], sizes[4]), 1);
        assert.deepEqual(pointers(absolute), [parts[2], parts[3], parts[1], parts[0]]);
    });

    test(`an object's rights are read through its descriptor's own pointers, ${width * 8}-bit`,
        ()=>{
            const { guest, call, descriptor, owner, group, dacl, out, flag } = setup();
            call('InitializeSecurityDescriptor', descriptor, 1);
            call('SetSecurityDescriptorOwner', descriptor, owner, 0);
            call('SetSecurityDescriptorGroup', descriptor, group, 0);
            call('SetSecurityDescriptorDacl', descriptor, 1, dacl, 0);
            assert.equal(call('OpenProcessToken', 0xffffffff, 8, out), 1);
            const token = guest.ptr(out);
            const [mapping, privileges, room, granted] = [0, 0x20, 0x60, 0x70].map(at=>
                out + 0x100 + at);
            guest.fill(mapping, 0, 16);
            guest.set32(room, 0x20);
            for (const [asked, status] of [[READ, 1], [2, 0]])
            {
                assert.equal(call('AccessCheck', descriptor, token, asked, mapping, privileges,
                    room, granted, flag), 1);
                assert.equal(guest.u32(flag), status, `asked ${asked}`);
            }
            // SE_KERNEL_OBJECT: pointers into the descriptor handed out.
            const outs = [0, 8, 16, 24].map(at=>out + at);
            guest.fill(out, 0xcc, 32);
            assert.equal(call('GetSecurityInfo', token, 6, 7, outs[0], outs[1], outs[2], 0,
                outs[3]), 0);
            const block = guest.ptr(outs[3]);
            assert.ok(block >= base + 0x4000);
            assert.deepEqual(outs.slice(0, 3).map(at=>guest.ptr(at)),
                [4, 8, 16].map(slot=>block + guest.u32(block + slot)));
        });
}
