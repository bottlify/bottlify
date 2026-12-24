/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * hnetcfg - the firewall's manager as Windows XP SP2 has it (netfw.h): HNetCfg.FwMgr, its policy
 * and profiles, and the applications and ports a setup lets through.
 *
 * There is no firewall in a bottle, so nothing is ever kept out: every port is allowed, the
 * firewall reads as off, and what a program lists is kept, not acted on, which is said once. The
 * lists are where XP keeps them, under the firewall policy's key in the registry, one value each
 * (`path:scope:Enabled:name`, `port:TCP:scope:Enabled:name`), so the program a setup adds is
 * there for whoever asks later, in another process or another run.
 */

import {
    DISPID_NEWENUM, E_INVALIDARG, E_POINTER, FILE_NOT_FOUND, createAutomation, refusal,
} from '../common/automation.js';
import { decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { HKEY_LOCAL_MACHINE } from '../advapi32/hkeys.js';
import { foldName } from '../../../system/text.js';

export const CLSID_NET_FW_MGR = '{304CE942-6E39-40D8-943A-B913C40C9CD4}';
export const CLSID_NET_FW_AUTHORIZED_APPLICATION = '{EC9846B3-2762-4A6B-A214-6ACB603462D2}';
export const CLSID_NET_FW_OPEN_PORT = '{0CA545C6-37AD-4A6C-BF92-9F7610067EF5}';

const IID = Object.freeze({
    manager: '{F7898AF5-CAC4-4632-A2EC-DA06E5111AF2}',
    policy: '{D46D2478-9AC9-4008-9DC7-5563CE5536CC}',
    profile: '{174A0DDA-E9F9-449D-993B-21AB667CA456}',
    applications: '{644EFD52-CCF9-486C-97A2-39F352570B30}',
    application: '{B5E64FFA-C2C5-444E-A301-FB5E00018050}',
    ports: '{C0E9D7FA-E07E-430A-B19A-090CE82D92E2}',
    port: '{E0483BA0-47FF-4D9C-A6D6-7741D0B195F7}',
});

const REG_SZ = 1;
const REG_DWORD = 4;
/** Where the policy is kept, a key for each profile. */
const POLICY = 'SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy';
/** The profiles by NET_FW_PROFILE_TYPE; the current one is the standard one, of no domain. */
const PROFILES = Object.freeze(['DomainProfile', 'StandardProfile']);
const NET_FW_PROFILE_STANDARD = 1;
const NET_FW_PROFILE_CURRENT = 2;
const NET_FW_IP_VERSION_ANY = 2;
const NET_FW_SCOPE_ALL = 0;
const NET_FW_SCOPE_LOCAL_SUBNET = 1;
const NET_FW_SCOPE_CUSTOM = 2;
/** The protocols a port is of, by NET_FW_IP_PROTOCOL. */
const PROTOCOLS = Object.freeze({ 6: 'TCP', 17: 'UDP' });
const NET_FW_IP_PROTOCOL_TCP = 6;
const ANY_ADDRESS = '*';
const LOCAL_SUBNET = 'LocalSubnet';

/** What one entry of a list is kept as, after its name in the list. */
const ENTRY = /^([^]*?):(Enabled|Disabled):([^]*)$/i;

/**
 * @typedef {Object} Entry  What an application and a port have alike.
 * @property {string | null} name
 * @property {string} remote  The addresses let through, as RemoteAddresses says them.
 * @property {boolean} enabled
 * @property {number | null} profile  The profile it is listed in, whose list its changes reach.
 */
/** @typedef {Entry & { image: string | null }} Application */
/** @typedef {Entry & { port: number, protocol: number }} Port */

/**
 * @typedef {Object} FirewallHost
 * @property {{ registerClass: (clsid: string, factory: () => any) => void }} registry
 * @property {import('../script/variant.js').GuestCom} com
 * @property {(object: any, iid: string) => number} publish
 * @property {any} hive
 * @property {(path: string) => string | null} imageAt
 *     A program's whole path, its environment variables expanded; null where no file is.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * RemoteAddresses as it is kept: one address given a mask of its own; refused where a token is no
 * address, or `*` is not alone.
 *
 * @param {string | null} text
 */
const addressesOf = text=>{
    const tokens = (text ?? '').split(',').map(token=>token.trim());
    if (tokens.length === 1 && tokens[0] === ANY_ADDRESS)
    {
        return ANY_ADDRESS;
    }
    return tokens.map(token=>{
        if (foldName(token) === foldName(LOCAL_SUBNET))
        {
            return LOCAL_SUBNET;
        }
        if (!/^[0-9a-f.:]+(?:\/[0-9.]+|-[0-9a-f.:]+)?$/i.test(token))
        {
            throw refusal(E_INVALIDARG);
        }
        return /^[0-9.]+$/.test(token) ? `${token}/255.255.255.255` : token;
    }).join(',');
};

/** @param {FirewallHost} host */
export function registerFirewallClasses(host){
    const { hive } = host;
    const automation = createAutomation(host);
    let told = false;
    const keptOnly = ()=>{
        if (!told)
        {
            told = true;
            host.divergence?.('INetFwProfile', 'there is no firewall here: what a program lets'
                + ' through or turns on is kept in the registry and nothing is kept out');
        }
    };

    /** @param {number} profile @param {string} [below] */
    const pathOf = (profile, below = '')=>`${POLICY}\\${PROFILES[profile]}${below}`;
    const machine = ()=>hive.root(HKEY_LOCAL_MACHINE);
    /** @param {number} profile @param {string} name */
    const readSwitch = (profile, name)=>{
        const key = hive.open(machine(), pathOf(profile));
        return key !== null && (hive.getValue(key, name)?.data[0] ?? 0) !== 0;
    };
    /** @param {number} profile @param {string} name @param {boolean} on */
    const writeSwitch = (profile, name, on)=>{
        keptOnly();
        hive.setValue(hive.create(machine(), pathOf(profile)).key, name, REG_DWORD,
            Uint8Array.of(on ? 1 : 0, 0, 0, 0));
    };

    /**
     * One of a profile's two lists, each entry a value whose text begins with its name.
     *
     * @template {Entry} E
     * @param {string} below  Its key, under the profile's.
     * @param {(entry: E) => string} nameOf
     * @param {(name: string) => Partial<E> | null} fromName
     */
    const listOf = (below, nameOf, fromName)=>{
        /** @param {number} profile */
        const opened = profile=>hive.open(machine(), pathOf(profile, below));
        /** @param {number} profile @param {any} value @returns {E[]} */
        const entryOf = (profile, value)=>{
            const text = decodeAnsi(value.data).split('\0')[0];
            const parts = foldName(text).startsWith(foldName(`${value.name}:`))
                ? ENTRY.exec(text.slice(value.name.length + 1)) : null;
            const own = parts && fromName(value.name);
            if (!own)
            {
                return [];
            }
            /** @type {any} */
            const entry = { ...own, profile, remote: parts[1], name: parts[3],
                enabled: foldName(parts[2]) === foldName('Enabled') };
            return [entry];
        };
        return {
            /** @param {number} profile @returns {E[]} */
            all: profile=>{
                const key = opened(profile);
                return key === null ? []
                    : hive.values(key).flatMap((/** @type {any} */ value)=>entryOf(profile, value));
            },
            /** @param {number} profile @param {string} name @returns {E} */
            named: (profile, name)=>{
                const key = opened(profile);
                const value = key === null ? null : hive.getValue(key, name);
                const [entry] = value ? entryOf(profile, value) : [];
                if (!entry)
                {
                    throw refusal(FILE_NOT_FOUND);
                }
                return entry;
            },
            /** @param {number} profile @param {E} entry */
            keep: (profile, entry)=>{
                keptOnly();
                const name = nameOf(entry);
                hive.setValue(hive.create(machine(), pathOf(profile, below)).key, name, REG_SZ,
                    encodeAnsi(`${name}:${entry.remote}:${entry.enabled ? 'Enabled' : 'Disabled'
                    }:${entry.name ?? ''}\0`));
            },
            /** @param {number} profile @param {string} name */
            drop: (profile, name)=>{
                const key = opened(profile);
                return key !== null && hive.deleteValue(key, name);
            },
            nameOf,
        };
    };
    const applications = listOf('\\AuthorizedApplications\\List',
        (/** @type {Application} */ { image })=>String(image), image=>({ image }));
    const ports = listOf('\\GloballyOpenPorts\\List',
        (/** @type {Port} */ { port, protocol })=>`${port}:${
            PROTOCOLS[/** @type {6 | 17} */ (protocol)]}`, name=>{
            const parts = /^(\d+):(TCP|UDP)$/i.exec(name);
            return parts && { port: Number(parts[1]),
                protocol: foldName(parts[2]) === foldName('TCP') ? 6 : 17 };
        });

    /**
     * Changes an entry: a listed one in its list at once, moved where its name changes.
     *
     * @template {Entry} E
     * @param {ReturnType<typeof listOf<E>>} list @param {E} entry @param {Partial<E>} change
     */
    const alter = (list, entry, change)=>{
        const before = entry.profile === null ? '' : list.nameOf(entry);
        Object.assign(entry, change);
        if (entry.profile !== null)
        {
            if (list.nameOf(entry) !== before)
            {
                list.drop(entry.profile, before);
            }
            list.keep(entry.profile, entry);
        }
    };

    /**
     * The members an application and a port have alike, by the DISPIDs each has them under.
     *
     * @template {Entry} E
     * @param {ReturnType<typeof listOf<E>>} list
     * @returns {(ids: { version: number, scope: number, remote: number, enabled: number })
     *     => Record<string, import('../common/automation.js').Member<E>>}
     */
    const shared = list=>ids=>({
        name: { id: 1, name: 'Name', type: 'text', get: entry=>entry.name,
            put: (entry, name)=>{
                if (!name)
                {
                    throw refusal(E_INVALIDARG);
                }
                alter(list, entry, /** @type {any} */ ({ name }));
            } },
        version: { id: ids.version, name: 'IpVersion', type: 'long',
            get: ()=>NET_FW_IP_VERSION_ANY, put: (_entry, version)=>{
                // "Only NET_FW_IP_VERSION_ANY is supported".
                if (version !== NET_FW_IP_VERSION_ANY)
                {
                    throw refusal(E_INVALIDARG);
                }
            } },
        scope: { id: ids.scope, name: 'Scope', type: 'long',
            get: ({ remote })=>(remote === ANY_ADDRESS ? NET_FW_SCOPE_ALL
                : foldName(remote) === foldName(LOCAL_SUBNET) ? NET_FW_SCOPE_LOCAL_SUBNET
                    : NET_FW_SCOPE_CUSTOM),
            put: (entry, scope)=>{
                if (scope !== NET_FW_SCOPE_ALL && scope !== NET_FW_SCOPE_LOCAL_SUBNET)
                {
                    throw refusal(E_INVALIDARG);
                }
                alter(list, entry, /** @type {any} */ ({
                    remote: scope === NET_FW_SCOPE_ALL ? ANY_ADDRESS : LOCAL_SUBNET }));
            } },
        remote: { id: ids.remote, name: 'RemoteAddresses', type: 'text',
            get: ({ remote })=>remote,
            put: (entry, text)=>alter(list, entry, /** @type {any} */ ({
                remote: addressesOf(text) })) },
        enabled: { id: ids.enabled, name: 'Enabled', type: 'flag',
            get: ({ enabled })=>enabled,
            put: (entry, enabled)=>alter(list, entry, /** @type {any} */ ({ enabled })) },
    });

    /** @param {string | null} path @returns {string} */
    const imageOf = path=>{
        if (!path)
        {
            throw refusal(E_INVALIDARG);
        }
        const image = host.imageAt(path);
        if (image === null)
        {
            throw refusal(FILE_NOT_FOUND);
        }
        return image;
    };
    /** A path to look up by, whether or not its file is still there. @param {string | null} path */
    const listedAs = path=>{
        if (!path)
        {
            throw refusal(E_INVALIDARG);
        }
        return host.imageAt(path) ?? path;
    };

    const app = shared(applications)({ version: 3, scope: 4, remote: 5, enabled: 6 });
    const application = automation.dual('INetFwAuthorizedApplication', IID.application, [
        app.name,
        { id: 2, name: 'ProcessImageFileName', type: 'text', get: ({ image })=>image,
            put: (entry, path)=>alter(applications, entry, { image: imageOf(path) }) },
        app.version, app.scope, app.remote, app.enabled,
    ]);

    /** @param {number} port @param {number} protocol */
    const portNamed = (port, protocol)=>{
        if (port < 0 || port > 0xffff || !(protocol in PROTOCOLS))
        {
            throw refusal(E_INVALIDARG);
        }
        return { port, protocol };
    };
    const open = shared(ports)({ version: 2, scope: 5, remote: 6, enabled: 7 });
    const openPort = automation.dual('INetFwOpenPort', IID.port, [
        open.name, open.version,
        { id: 3, name: 'Protocol', type: 'long', get: ({ protocol })=>protocol,
            put: (entry, protocol)=>alter(ports, entry, portNamed(entry.port, protocol)) },
        { id: 4, name: 'Port', type: 'long', get: ({ port })=>port,
            put: (entry, port)=>alter(ports, entry, portNamed(port, entry.protocol)) },
        open.scope, open.remote, open.enabled,
        { id: 8, name: 'BuiltIn', type: 'flag', get: ()=>false },
    ]);

    /** @type {import('../common/automation.js').Member<{ profile: number }>[]} */
    const applicationMembers = [
        { id: 1, name: 'Count', type: 'long',
            get: ({ profile })=>applications.all(profile).length },
        { id: 2, name: 'Add', takes: ['object'], call: async({ profile }, pointer)=>{
            if (pointer === 0)
            {
                throw refusal(E_INVALIDARG);
            }
            const asked = await application.read(pointer, ['Name', 'ProcessImageFileName',
                'RemoteAddresses', 'Enabled']);
            if (!asked.Name)
            {
                throw refusal(E_INVALIDARG);
            }
            applications.keep(profile, { image: imageOf(asked.ProcessImageFileName), profile,
                name: asked.Name, remote: addressesOf(asked.RemoteAddresses),
                enabled: asked.Enabled });
        } },
        { id: 3, name: 'Remove', takes: ['text'],
            call: ({ profile }, path)=>void applications.drop(profile, listedAs(path)) },
        { id: 4, name: 'Item', takes: ['text'], gives: 'object', call: ({ profile }, path)=>
            application.hand(applications.named(profile, listedAs(path))) },
        { id: DISPID_NEWENUM, name: '_NewEnum', type: 'unknown', get: ({ profile })=>
            automation.enumerate(applications.all(profile).map(entry=>
                ()=>application.hand(entry))) },
    ];
    const applicationList = automation.dual('INetFwAuthorizedApplications', IID.applications,
        applicationMembers);

    /** @type {import('../common/automation.js').Member<{ profile: number }>[]} */
    const portMembers = [
        { id: 1, name: 'Count', type: 'long', get: ({ profile })=>ports.all(profile).length },
        { id: 2, name: 'Add', takes: ['object'], call: async({ profile }, pointer)=>{
            if (pointer === 0)
            {
                throw refusal(E_INVALIDARG);
            }
            const asked = await openPort.read(pointer, ['Name', 'Protocol', 'Port',
                'RemoteAddresses', 'Enabled']);
            if (!asked.Name || asked.Port === 0)
            {
                throw refusal(E_INVALIDARG);
            }
            ports.keep(profile, { ...portNamed(asked.Port, asked.Protocol), profile,
                name: asked.Name, remote: addressesOf(asked.RemoteAddresses),
                enabled: asked.Enabled });
        } },
        { id: 3, name: 'Remove', takes: ['long', 'long'],
            call: ({ profile }, port, protocol)=>void ports.drop(profile,
                ports.nameOf(/** @type {any} */ (portNamed(port, protocol)))) },
        { id: 4, name: 'Item', takes: ['long', 'long'], gives: 'object',
            call: ({ profile }, port, protocol)=>openPort.hand(ports.named(profile,
                ports.nameOf(/** @type {any} */ (portNamed(port, protocol))))) },
        { id: DISPID_NEWENUM, name: '_NewEnum', type: 'unknown', get: ({ profile })=>
            automation.enumerate(ports.all(profile).map(entry=>()=>openPort.hand(entry))) },
    ];
    const portList = automation.dual('INetFwOpenPorts', IID.ports, portMembers);

    /**
     * A switch of the profile's, kept as XP keeps it.
     *
     * @param {number} id @param {string} name @param {string} value
     * @returns {import('../common/automation.js').Member<{ profile: number }>}
     */
    const kept = (id, name, value)=>({ id, name, type: 'flag',
        get: ({ profile })=>readSwitch(profile, value),
        put: ({ profile }, on)=>writeSwitch(profile, value, on) });
    /** @type {import('../common/automation.js').Member<{ profile: number }>[]} */
    const profileMembers = [
        { id: 1, name: 'Type', type: 'long', get: ({ profile })=>profile },
        kept(2, 'FirewallEnabled', 'EnableFirewall'),
        kept(3, 'ExceptionsNotAllowed', 'DoNotAllowExceptions'),
        kept(4, 'NotificationsDisabled', 'DisableNotifications'),
        kept(5, 'UnicastResponsesToMulticastBroadcastDisabled',
            'DisableUnicastResponsesToMulticastBroadcast'),
        { id: 6, name: 'RemoteAdminSettings', type: 'object' },
        { id: 7, name: 'IcmpSettings', type: 'object' },
        { id: 8, name: 'GloballyOpenPorts', type: 'object',
            get: ({ profile })=>portList.hand({ profile }) },
        { id: 9, name: 'Services', type: 'object' },
        { id: 10, name: 'AuthorizedApplications', type: 'object',
            get: ({ profile })=>applicationList.hand({ profile }) },
    ];
    const profiles = automation.dual('INetFwProfile', IID.profile, profileMembers);

    const policy = automation.dual('INetFwPolicy', IID.policy, [
        { id: 1, name: 'CurrentProfile', type: 'object',
            get: ()=>profiles.hand({ profile: NET_FW_PROFILE_STANDARD }) },
        { id: 2, name: 'GetProfileByType', takes: ['long'], gives: 'object', call: (_state, type)=>{
            if (type < 0 || type > NET_FW_PROFILE_CURRENT)
            {
                throw refusal(E_INVALIDARG);
            }
            return profiles.hand({ profile: Math.min(type, NET_FW_PROFILE_STANDARD) });
        } },
    ]);

    const manager = automation.dual('INetFwMgr', IID.manager, [
        { id: 1, name: 'LocalPolicy', type: 'object', get: ()=>policy.hand(null) },
        { id: 2, name: 'CurrentProfileType', type: 'long', get: ()=>NET_FW_PROFILE_STANDARD },
        { id: 3, name: 'RestoreDefaults', call: ()=>{
            for (const profile of PROFILES.keys())
            {
                for (const list of [applications, ports])
                {
                    list.all(profile).forEach((/** @type {any} */ entry)=>
                        list.drop(profile, list.nameOf(entry)));
                }
                const key = hive.open(machine(), pathOf(profile));
                if (key !== null)
                {
                    hive.values(key).map((/** @type {any} */ value)=>value.name)
                        .forEach((/** @type {string} */ name)=>hive.deleteValue(key, name));
                }
            }
        } },
        { id: 4, name: 'IsPortAllowed',
            takes: ['text', 'long', 'long', 'text', 'long', 'variant', 'variant'],
            call: async(_state, _image, version, port, address, protocol, allowed, restricted)=>{
                if (allowed === 0 || restricted === 0)
                {
                    throw refusal(E_POINTER);
                }
                portNamed(port, protocol);
                if (version < 0 || version > NET_FW_IP_VERSION_ANY
                    || address && version === NET_FW_IP_VERSION_ANY)
                {
                    throw refusal(E_INVALIDARG);
                }
                await automation.fill(allowed, true);
                await automation.fill(restricted, false);
            } },
        { id: 5, name: 'IsIcmpTypeAllowed',
            takes: ['long', 'text', 'byte', 'variant', 'variant'] },
    ]);

    /** What an entry is before a program says otherwise. */
    const fresh = Object.freeze({ name: null, remote: ANY_ADDRESS, enabled: true, profile: null });
    host.registry.registerClass(CLSID_NET_FW_MGR, ()=>({ interfaces: [manager.descriptor] }));
    host.registry.registerClass(CLSID_NET_FW_AUTHORIZED_APPLICATION, ()=>({
        interfaces: [application.descriptor], state: { ...fresh, image: null } }));
    host.registry.registerClass(CLSID_NET_FW_OPEN_PORT, ()=>({
        interfaces: [openPort.descriptor],
        state: { ...fresh, port: 0, protocol: NET_FW_IP_PROTOCOL_TCP } }));
}
