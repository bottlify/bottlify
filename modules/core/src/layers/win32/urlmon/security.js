/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Internet security manager: which zone a URL belongs to and what that
 * zone lets it do. The .NET runtime asks it the zone of every assembly it
 * loads, as evidence, and stops the program when the manager cannot be made.
 *
 * Everything this machine runs is on its own volume, so a file - a `file:`
 * URL or a path - is the local machine's zone and allowed what it asks;
 * anything else is the Internet zone, where an action is refused and said
 * once: no zone here is set up beyond that.
 */

import { canonicalUrl } from './monikers.js';
import {
    CLSID_INTERNET_ZONE_MANAGER, URLZONE_INTERNET, createZoneManager, policyOf, zoneManagerClass,
} from './zones.js';
import { wholeAddress } from '../common/pointers.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_NOT_SUFFICIENT_BUFFER = 0x8007007a | 0;
const INET_E_DEFAULT_ACTION = 0x800c0011 | 0;

export const URLZONE_LOCAL_MACHINE = 0;
export { URLZONE_INTERNET };

export const CLSID_INTERNET_SECURITY_MANAGER = '{7B8A2D94-0AC9-11D1-896C-00C04FB6BFC4}';
const IID_IINTERNETSECURITYMANAGER = '{79EAC9EE-BAF9-11CE-8C82-00AA004BA90B}';

/** The zone a URL belongs to. @param {string} url */
export const zoneOfUrl = url=>(/^file:/i.test(canonicalUrl(url, null))
    ? URLZONE_LOCAL_MACHINE : URLZONE_INTERNET);

/**
 * GetSecurityId's answer: the scheme, a colon, the host for a URL that has
 * one, then the zone as four bytes.
 *
 * @param {string} url
 */
export function securityId(url){
    const canonical = canonicalUrl(url, null);
    const scheme = canonical.slice(0, canonical.indexOf(':') + 1).toLowerCase();
    const zone = zoneOfUrl(url);
    const site = zone === URLZONE_LOCAL_MACHINE ? ''
        : (canonical.slice(scheme.length).match(/^\/\/([^/?#:]*)/)?.[1] ?? '').toLowerCase();
    const text = scheme + site;
    const bytes = new Uint8Array(text.length + 4);
    for (let i = 0; i < text.length; i++)
    {
        bytes[i] = text.charCodeAt(i) & 0xff;
    }
    new DataView(bytes.buffer).setUint32(text.length, zone, true);
    return bytes;
}

/** @typedef {import('./zones.js').SecurityHost} SecurityHost */

/** @param {SecurityHost} host @returns {import('../ole32/objects.js').ComClassDefinition} */
export function securityManagerClass(host){
    const { guest } = host;
    /** @param {number} address */
    const urlAt = address=>guest.wstr(address, 0x8000);
    const said = new Set();
    /** @param {string} api @param {string} what */
    const sayOnce = (api, what)=>{
        if (!said.has(what))
        {
            said.add(what);
            host.divergence?.(api, what);
        }
    };

    let site = 0;
    return {
        interfaces: [{ id: IID_IINTERNETSECURITYMANAGER, methods: [
            { sig: 'HRESULT SetSecuritySite(IInternetSecurityMgrSite *pSite)',
                name: 'SetSecuritySite', invoke: (_, [given])=>{
                    site = given;
                    return S_OK;
                } },
            { sig: 'HRESULT GetSecuritySite(IInternetSecurityMgrSite **ppSite)',
                name: 'GetSecuritySite', invoke: (_, [out])=>{
                    if (out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    guest.setPtr(out, site);
                    return S_OK;
                } },
            { sig: 'HRESULT MapUrlToZone(LPCWSTR pwszUrl, DWORD *pdwZone, DWORD dwFlags)',
                name: 'MapUrlToZone', invoke: (_, [url, out])=>{
                    if (url === 0 || out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    guest.set32(out, zoneOfUrl(urlAt(url)));
                    return S_OK;
                } },
            { sig: 'HRESULT GetSecurityId(LPCWSTR pwszUrl, BYTE *pbSecurityId, DWORD '
                    + '*pcbSecurityId, DWORD_PTR dwReserved)',
            name: 'GetSecurityId', invoke: (_, [url, out, size])=>{
                if (url === 0 || out === 0 || size === 0)
                {
                    return E_INVALIDARG;
                }
                const id = securityId(urlAt(url));
                const room = guest.u32(size);
                guest.set32(size, id.length);
                if (room < id.length)
                {
                    return E_NOT_SUFFICIENT_BUFFER;
                }
                guest.setBytes(out, id);
                return S_OK;
            } },
            { sig: 'HRESULT ProcessUrlAction(LPCWSTR pwszUrl, DWORD dwAction, BYTE *pPolicy, '
                    + 'DWORD cbPolicy, BYTE *pContext, DWORD cbContext, DWORD dwFlags, DWORD '
                    + 'dwReserved)',
            name: 'ProcessUrlAction',
            invoke: (_, [url, , policy, policySize])=>{
                if (url === 0)
                {
                    return E_INVALIDARG;
                }
                const local = zoneOfUrl(urlAt(url)) === URLZONE_LOCAL_MACHINE;
                if (!local)
                {
                    sayOnce('IInternetSecurityManager::ProcessUrlAction',
                        'an action outside the local machine zone is refused');
                }
                if (policy !== 0 && (policySize >>> 0) >= 4)
                {
                    guest.set32(policy, policyOf(zoneOfUrl(urlAt(url))));
                }
                return local ? S_OK : S_FALSE;
            } },
            { sig: 'HRESULT QueryCustomPolicy(LPCWSTR pwszUrl, REFGUID guidKey, BYTE '
                    + '**ppPolicy, DWORD *pcbPolicy, BYTE *pContext, DWORD cbContext, DWORD '
                    + 'dwReserved)',
            name: 'QueryCustomPolicy', invoke: ()=>INET_E_DEFAULT_ACTION },
            { sig: 'HRESULT SetZoneMapping(DWORD dwZone, LPCWSTR lpszPattern, DWORD dwFlags)',
                name: 'SetZoneMapping', invoke: ()=>{
                    sayOnce('IInternetSecurityManager::SetZoneMapping',
                        'zone mappings are not kept');
                    return E_NOTIMPL;
                } },
            { sig: 'HRESULT GetZoneMappings(DWORD dwZone, IEnumString **ppenumString, DWORD '
                    + 'dwFlags)',
            name: 'GetZoneMappings', invoke: (_, [, out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                sayOnce('IInternetSecurityManager::GetZoneMappings', 'no zone has mappings');
                return E_NOTIMPL;
            } },
        ] }],
    };
}

/**
 * The security and the zone managers: urlmon's calls that make them, and their classes.
 *
 * @param {SecurityHost} host
 */
export function createSecurityManager(host){
    host.registry?.registerClass(CLSID_INTERNET_SECURITY_MANAGER, ()=>securityManagerClass(host));
    host.registry?.registerClass(CLSID_INTERNET_ZONE_MANAGER, ()=>zoneManagerClass(host));
    return {
        ...createZoneManager(host),
        CoInternetCreateSecurityManager: {
            sig: 'HRESULT CoInternetCreateSecurityManager(IServiceProvider *pSP, '
                + 'IInternetSecurityManager **ppSM, DWORD dwReserved)',
            /** @param {number[]} args */
            handler: ([, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return E_INVALIDARG;
                }
                const pointer = host.vtables.publish(host.makeObject(
                    CLSID_INTERNET_SECURITY_MANAGER, securityManagerClass(host)),
                IID_IINTERNETSECURITYMANAGER);
                host.guest.setPtr(out, pointer);
                return pointer === 0 ? 0x8007000e | 0 : S_OK;
            },
        },
    };
}
