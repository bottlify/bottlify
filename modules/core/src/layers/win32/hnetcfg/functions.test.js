/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createHive } from '../advapi32/registry.js';
import { createRegistryService } from '../advapi32/registry-service.js';
import { asDeclared } from '../common/com-declared.fixture.js';
import { createComRegistry } from '../ole32/objects.js';
import { createGuestBridge } from '../script/guest-dispatch.js';
import { createFakeGuest } from '../script/guest.fixture.js';
import {
    CLSID_NET_FW_AUTHORIZED_APPLICATION, CLSID_NET_FW_MGR, CLSID_NET_FW_OPEN_PORT,
    registerFirewallClasses,
} from './functions.js';

const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_POINTER = 0x80004003 | 0;
const FILE_NOT_FOUND = 0x80070002 | 0;
const DISP_E_MEMBERNOTFOUND = 0x80020003 | 0;
const DISP_E_TYPEMISMATCH = 0x80020005 | 0;
const DISP_E_UNKNOWNNAME = 0x80020006 | 0;
const DISP_E_BADPARAMCOUNT = 0x8002000e | 0;
const IID_MANAGER = '{F7898AF5-CAC4-4632-A2EC-DA06E5111AF2}';
const IID_APPLICATION = '{B5E64FFA-C2C5-444E-A301-FB5E00018050}';
const IID_PORT = '{E0483BA0-47FF-4D9C-A6D6-7741D0B195F7}';
const GAME = 'C:\\Games\\Quake\\quake.exe';
const LIST = 'SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\'
    + 'StandardProfile\\AuthorizedApplications\\List';
const HKLM = 0x80000002;

/** @param {4 | 8} pointerSize @param {any} [hive] */
function setup(pointerSize, hive = createRegistryService(createHive())){
    const fake = createFakeGuest(1 << 20, pointerSize);
    const registry = createComRegistry();
    /** @type {string[]} */
    const said = [];
    /** @type {any[]} */
    const objects = [];
    const publish = (/** @type {any} */ object, /** @type {string} */ iid)=>{
        objects.push(object);
        return fake.publish(object, iid);
    };
    registerFirewallClasses({ registry, com: fake.com, publish, hive,
        imageAt: path=>(path.toLowerCase().replace('%games%', 'c:\\games') === GAME.toLowerCase()
            ? GAME : null),
        divergence: (api, detail)=>said.push(`${api}: ${detail}`) });
    /** The slots of an object's table, by name. @param {number} pointer */
    const slots = pointer=>{
        const object = fake.publishedObjects.get(pointer);
        const face = object.interfaceFor([IID_MANAGER, IID_APPLICATION, IID_PORT,
            '{D46D2478-9AC9-4008-9DC7-5563CE5536CC}', '{174A0DDA-E9F9-449D-993B-21AB667CA456}',
            '{644EFD52-CCF9-486C-97A2-39F352570B30}', '{C0E9D7FA-E07E-430A-B19A-090CE82D92E2}',
            '{00020404-0000-0000-C000-000000000046}'].find(iid=>object.interfaceFor(iid)));
        return face.methods.map((/** @type {any} */ method)=>method.name);
    };
    const out = fake.allocate(32);
    /** Calls a method by its name through the vtable, `this` and all. */
    const call = async(/** @type {number} */ pointer, /** @type {string} */ name,
        /** @type {number[]} */ ...args)=>
        await fake.callMethod(pointer, slots(pointer).indexOf(name), args) | 0;
    return {
        ...fake, call, said, hive, out, objects,
        /** @param {string} clsid @param {string} iid */
        create: (clsid, iid)=>fake.publish(registry.create(clsid), iid),
        /**
         * What a call leaves at its last argument.
         *
         * @param {number} pointer @param {string} name
         * @param {'ptr' | 'i32' | 'text' | 'flag'} kind
         * @param {number[]} args @returns {Promise<any>}
         */
        async ask(pointer, name, kind, ...args){
            fake.guest.fill(out, 0xcc, 8);
            const hr = await call(pointer, name, ...args, out);
            assert.equal(hr, 0, name);
            if (kind === 'text')
            {
                const at = fake.guest.ptr(out);
                const text = at === 0 ? null : fake.readBstr(at);
                await fake.com.oleaut32('SysFreeString', [at]);
                return text;
            }
            return kind === 'ptr' ? fake.guest.ptr(out)
                : kind === 'flag' ? fake.guest.u16(out) : fake.guest.i32(out);
        },
        /** @param {string} text */
        bstr: text=>fake.sysAllocString(text),
    };
}

/** The current profile's list of applications. @param {ReturnType<typeof setup>} s */
const applicationsOf = async s=>{
    const manager = s.create(CLSID_NET_FW_MGR, IID_MANAGER);
    const policy = await s.ask(manager, 'get_LocalPolicy', 'ptr');
    const profile = await s.ask(policy, 'get_CurrentProfile', 'ptr');
    return { manager, policy, profile,
        list: await s.ask(profile, 'get_AuthorizedApplications', 'ptr') };
};

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    const bits = `${pointerSize * 8}-bit`;

    test(`a setup lets its program through the firewall and reads it back, ${bits}`, async()=>{
        const s = setup(pointerSize);
        const { manager, policy, profile, list } = await applicationsOf(s);
        assert.equal(await s.ask(manager, 'get_CurrentProfileType', 'i32'), 1);
        assert.equal(await s.ask(profile, 'get_Type', 'i32'), 1);
        assert.equal(await s.ask(profile, 'get_FirewallEnabled', 'flag'), 0, 'there is none');
        assert.equal(await s.ask(list, 'get_Count', 'i32'), 0);
        assert.equal(await s.call(list, 'Item', s.bstr(GAME), s.out), FILE_NOT_FOUND);
        assert.equal(s.guest.ptr(s.out), 0);

        // Wine's policy.c test_NetFwAuthorizedApplication: none at first, none refused.
        const app = s.create(CLSID_NET_FW_AUTHORIZED_APPLICATION, IID_APPLICATION);
        assert.equal(await s.call(app, 'get_ProcessImageFileName', 0), E_POINTER);
        assert.equal(await s.ask(app, 'get_ProcessImageFileName', 'text'), null);
        assert.equal(await s.call(app, 'put_ProcessImageFileName', 0), E_INVALIDARG);
        assert.equal(await s.call(app, 'put_ProcessImageFileName', s.bstr('')), E_INVALIDARG);
        assert.equal(await s.call(app, 'put_ProcessImageFileName', s.bstr('C:\\no.exe')),
            FILE_NOT_FOUND, '"reference an existing application"');
        assert.equal(await s.call(list, 'Add', app), E_INVALIDARG, 'no name yet');
        assert.equal(await s.call(app, 'put_ProcessImageFileName',
            s.bstr('%games%\\quake\\QUAKE.exe')), 0);
        assert.equal(await s.call(app, 'put_Name', s.bstr('Quake: the game')), 0);
        assert.equal(await s.ask(app, 'get_IpVersion', 'i32'), 2);
        assert.equal(await s.call(app, 'put_IpVersion', 0), E_INVALIDARG);
        assert.equal(await s.call(app, 'put_Scope', 2), E_INVALIDARG);
        assert.equal(await s.ask(app, 'get_RemoteAddresses', 'text'), '*');
        assert.equal(await s.ask(app, 'get_Enabled', 'flag'), 0xffff);
        assert.deepEqual(s.said, [], 'nothing is let through yet');
        assert.equal(await s.call(list, 'Add', app), 0);
        assert.equal(await s.call(list, 'Add', app), 0, 'the same program again is one entry');
        assert.equal(s.said.length, 1, 'said once');
        assert.match(s.said[0], /no firewall/);
        assert.equal(await s.ask(list, 'get_Count', 'i32'), 1);

        // Kept where XP keeps it, and read back by another process.
        const key = s.hive.open(s.hive.root(HKLM), LIST);
        assert.equal(Buffer.from(s.hive.getValue(key, GAME).data).toString('latin1'),
            `${GAME}:*:Enabled:Quake: the game\0`);
        const later = setup(pointerSize, s.hive);
        const there = await applicationsOf(later);
        const item = await later.ask(there.list, 'Item', 'ptr', later.bstr(GAME.toLowerCase()));
        assert.equal(await later.ask(item, 'get_Name', 'text'), 'Quake: the game');
        assert.equal(await later.ask(item, 'get_ProcessImageFileName', 'text'), GAME);
        assert.equal(await later.ask(item, 'get_Scope', 'i32'), 0);

        // "All configuration changes take effect immediately."
        assert.equal(await later.call(item, 'put_Enabled', 0), 0);
        assert.equal(await later.call(item, 'put_RemoteAddresses',
            later.bstr('localsubnet, 10.0.0.2,fe80::1')), 0);
        assert.equal(await later.call(item, 'put_RemoteAddresses', later.bstr('*,10.0.0.2')),
            E_INVALIDARG);
        const [again] = [await s.ask(list, 'Item', 'ptr', s.bstr(GAME))];
        assert.equal(await s.ask(again, 'get_Enabled', 'flag'), 0);
        assert.equal(await s.ask(again, 'get_RemoteAddresses', 'text'),
            'LocalSubnet,10.0.0.2/255.255.255.255,fe80::1');
        assert.equal(await s.ask(again, 'get_Scope', 'i32'), 2);

        assert.equal(await s.call(list, 'Remove', s.bstr(GAME)), 0);
        assert.equal(await s.ask(list, 'get_Count', 'i32'), 0);
        assert.equal(await s.call(policy, 'GetProfileByType', 3, s.out), E_INVALIDARG);
        const domain = await s.ask(policy, 'GetProfileByType', 'ptr', 0);
        assert.equal(await s.ask(domain, 'get_Type', 'i32'), 0);
    });

    test(`a port let through, the whole list walked, and the defaults restored, ${bits}`,
        async()=>{
            const s = setup(pointerSize);
            const { manager, profile } = await applicationsOf(s);
            const list = await s.ask(profile, 'get_GloballyOpenPorts', 'ptr');
            const port = s.create(CLSID_NET_FW_OPEN_PORT, IID_PORT);
            assert.equal(await s.ask(port, 'get_Protocol', 'i32'), 6, 'TCP for new ports');
            assert.equal(await s.call(port, 'put_Name', s.bstr('Game server')), 0);
            assert.equal(await s.call(list, 'Add', port), E_INVALIDARG, 'no port yet');
            assert.equal(await s.call(port, 'put_Port', 0x10000), E_INVALIDARG);
            for (const [number, protocol] of [[27015, 17], [27016, 6]])
            {
                assert.equal(await s.call(port, 'put_Port', number), 0);
                assert.equal(await s.call(port, 'put_Protocol', protocol), 0);
                assert.equal(await s.call(list, 'Add', port), 0);
            }
            assert.equal(await s.call(list, 'Item', 27015, 6, s.out), FILE_NOT_FOUND);
            const item = await s.ask(list, 'Item', 'ptr', 27015, 17);
            assert.equal(await s.ask(item, 'get_BuiltIn', 'flag'), 0);
            assert.equal(await s.call(item, 'put_Port', 27017), 0, 'moved in the list');
            assert.equal(await s.call(list, 'Item', 27015, 17, s.out), FILE_NOT_FOUND);

            const walk = await s.ask(list, 'get__NewEnum', 'ptr');
            const variants = s.allocate(3 * s.variantBytes);
            assert.equal(await s.call(walk, 'Next', 3, variants, 0), E_POINTER);
            assert.equal(await s.call(walk, 'Next', 3, variants, s.out), 1, 'two of three');
            assert.equal(s.guest.u32(s.out), 2);
            const numbers = [];
            for (const at of [variants, variants + s.variantBytes])
            {
                numbers.push(await s.ask(s.readVariant(at).pointer, 'get_Port', 'i32'));
            }
            assert.deepEqual(numbers.sort(), [27016, 27017]);
            assert.equal(await s.call(walk, 'Reset'), 0);
            assert.equal(await s.call(walk, 'Skip', 2), 0);
            assert.equal(await s.call(walk, 'Skip', 1), 1);

            // Nothing is kept out, whoever asks.
            const [allowed, restricted] = [variants, variants + s.variantBytes];
            assert.equal(await s.call(manager, 'IsPortAllowed', 0, 2, 80, 0, 6, allowed,
                restricted), 0);
            assert.deepEqual([s.readVariant(allowed), s.readVariant(restricted)], [true, false]);
            assert.equal(await s.call(manager, 'IsPortAllowed', 0, 2, 80, 0, 1, allowed,
                restricted), E_INVALIDARG);

            assert.equal(await s.call(profile, 'put_FirewallEnabled', 0xffff), 0);
            assert.equal(await s.ask(profile, 'get_FirewallEnabled', 'flag'), 0xffff);
            assert.equal(await s.call(manager, 'RestoreDefaults'), 0);
            assert.equal(await s.ask(list, 'get_Count', 'i32'), 0);
            assert.equal(await s.ask(profile, 'get_FirewallEnabled', 'flag'), 0);
        });

    test(`the same by name, as a setup's script asks, ${bits}`, async()=>{
        const s = setup(pointerSize);
        const bridge = createGuestBridge(s.com, { exportObject: ()=>0 });
        /** @param {number} pointer @returns {any} */
        const scripted = pointer=>bridge.codec.read((at=>{
            s.guest.fill(at, 0, s.variantBytes);
            s.guest.set16(at, 9);
            s.guest.setPtr(at + 8, pointer);
            return at;
        })(s.allocate(s.variantBytes)), true);
        const manager = await scripted(s.create(CLSID_NET_FW_MGR, IID_MANAGER));
        const profile = await (await manager.get('localpolicy', [])).get('CurrentProfile', []);
        const list = await profile.get('AuthorizedApplications', []);
        const app = await scripted(s.create(CLSID_NET_FW_AUTHORIZED_APPLICATION,
            IID_APPLICATION));
        assert.equal(await app.get('Name', []), '', 'none is an empty string to a script');
        await app.put('ProcessImageFileName', GAME, []);
        await app.put('Name', 'Quake', []);
        await app.put('Scope', '1', []);
        await app.put('Enabled', 1, []);
        await list.call('Add', [app]);
        assert.equal(await list.get('Count', []), 1);
        const item = await list.call('Item', [GAME]);
        assert.deepEqual([await item.get('Name', []), await item.get('RemoteAddresses', []),
            await item.get('Enabled', [])], ['Quake', 'LocalSubnet', true]);

        /** @param {Promise<unknown>} asked @param {number} number */
        const refused = (asked, number)=>assert.rejects(asked,
            (/** @type {any} */ e)=>e.number === number || assert.fail(String(e.number)));
        await refused(list.call('Item', ['C:\\none.exe']), FILE_NOT_FOUND);
        await refused(list.call('Item', []), DISP_E_BADPARAMCOUNT);
        await refused(list.put('Count', 3, []), DISP_E_MEMBERNOTFOUND);
        await refused(app.put('Scope', 'wide', []), DISP_E_TYPEMISMATCH);
        await refused(app.get('Colour', []), DISP_E_UNKNOWNNAME);
        await refused(profile.get('Services', []), E_NOTIMPL);
        assert.match(s.said.at(-1) ?? '', /get_Services: not implemented/);
    });
}

test('each interface is as netfw.h declares it', async()=>{
    const s = setup(4);
    const { manager, policy, profile, list } = await applicationsOf(s);
    const ports = await s.ask(profile, 'get_GloballyOpenPorts', 'ptr');
    const made = [manager, policy, profile, list, ports,
        s.create(CLSID_NET_FW_AUTHORIZED_APPLICATION, IID_APPLICATION),
        s.create(CLSID_NET_FW_OPEN_PORT, IID_PORT)];
    for (const [k, iid] of [IID_MANAGER, '{D46D2478-9AC9-4008-9DC7-5563CE5536CC}',
        '{174A0DDA-E9F9-449D-993B-21AB667CA456}', '{644EFD52-CCF9-486C-97A2-39F352570B30}',
        '{C0E9D7FA-E07E-430A-B19A-090CE82D92E2}', IID_APPLICATION, IID_PORT].entries())
    {
        const object = s.publishedObjects.get(made[k]);
        assert.equal(asDeclared(iid, object.interfaceFor(iid).methods), null);
        assert.equal(s.publish(object, '{00020400-0000-0000-C000-000000000046}') !== 0, true);
    }
});
