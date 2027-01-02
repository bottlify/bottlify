/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Internet zone manager: the five zones every Windows has, what each is called and what it
 * lets a page do. Nothing here is set up beyond that: a zone's policy is the security manager's
 * for it (`security.js`), and a change of one is refused and said once.
 */

import { struct } from '../../../system/layout.js';

const S_OK = 0;
const E_NOTIMPL = 0x80004001 | 0;
const E_FAIL = 0x80004005 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const E_INVALIDARG = 0x80070057 | 0;

export const CLSID_INTERNET_ZONE_MANAGER = '{7B8A2D95-0AC9-11D1-896C-00C04FB6BFC4}';
const IID_IINTERNETZONEMANAGER = '{79EAC9EF-BAF9-11CE-8C82-00AA004BA90B}';
const IID_IINTERNETZONEMANAGEREX = '{A4C23339-8E06-431E-9BF4-7E711C085648}';
const IID_IINTERNETZONEMANAGEREX2 = '{EDC17559-DD5D-4846-8EEF-8BECBA5A4ABF}';

const URLPOLICY_ALLOW = 0;
const URLPOLICY_DISALLOW = 3;
/** The first zone whose pages are not this machine's or its network's. */
export const URLZONE_INTERNET = 3;

/** URLTEMPLATE: what a zone's policies were set from. */
const [CUSTOM, LOW, MEDIUM_LOW, MEDIUM, HIGH] = [0, 0x10000, 0x10500, 0x11000, 0x12000];
const [PATH_UNITS, DESCRIPTION_UNITS] = [260, 200];
/** The same at either width: it has no pointer. */
const ZONEATTRIBUTES = struct([['cbSize', 'u32'], ['szDisplayName', 'u16', PATH_UNITS],
    ['szDescription', 'u16', DESCRIPTION_UNITS], ['szIconPath', 'u16', PATH_UNITS],
    ['dwTemplateMinLevel', 'u32'], ['dwTemplateRecommended', 'u32'],
    ['dwTemplateCurrentLevel', 'u32'], ['dwFlags', 'u32']]).at(4);

/** The zones by their numbers, `levels` the least, the recommended, the current and the flags. */
const ZONES = Object.freeze([
    { name: 'Computer', about: 'Your computer', icon: 'explorer.exe#0100',
        levels: [CUSTOM, CUSTOM, CUSTOM, 0x21] },
    { name: 'Local intranet', about: 'Websites found on your intranet', icon: 'shell32.dll#0018',
        levels: [LOW, MEDIUM_LOW, MEDIUM_LOW, 0xdb] },
    { name: 'Trusted sites', about: 'Websites you trust with your computer and files',
        icon: 'inetcpl.cpl#00004480', levels: [LOW, LOW, LOW, 0x47] },
    { name: 'Internet', about: 'Websites that are in no other zone', icon: 'inetcpl.cpl#001313',
        levels: [MEDIUM, MEDIUM, MEDIUM, 1] },
    { name: 'Restricted sites', about: 'Websites that may damage your computer or files',
        icon: 'inetcpl.cpl#00004481', levels: [HIGH, HIGH, HIGH, 3] },
]);

/** What a zone lets a page do, whatever it asks. @param {number} zone */
export const policyOf = zone=>(zone < URLZONE_INTERNET ? URLPOLICY_ALLOW : URLPOLICY_DISALLOW);

/** @typedef {{ guest: import('../common/guest.js').Guest }
 *     & Pick<import('./monikers.js').UrlmonHost, 'vtables' | 'makeObject' | 'divergence'>
 *     & { registry?: import('../ole32/objects.js').ComRegistry }} SecurityHost
 *     `registry`: where CoCreateInstance finds the managers' classes */

/** @param {SecurityHost} host @returns {import('../ole32/objects.js').ComClassDefinition} */
export function zoneManagerClass(host){
    const { guest } = host;
    /** The enumerators not ended. @type {Set<number>} */
    const enumerators = new Set();
    let last = 0;
    /** @type {Set<string>} */
    const said = new Set();
    /** @param {string} name @param {string} what */
    const refused = (name, what)=>()=>{
        said.has(name) || host.divergence?.(`IInternetZoneManager::${name}`, what);
        said.add(name);
        return E_NOTIMPL;
    };
    const unkept = 'a zone is as Windows has it set up: what a program changes is not kept';

    /** @param {any} _ @param {number[]} args */
    const attributes = (_, [zone, out])=>{
        if (out === 0)
        {
            return E_INVALIDARG;
        }
        const known = ZONES[zone];
        if (!known)
        {
            return E_FAIL;
        }
        guest.fill(out, 0, ZONEATTRIBUTES.SIZE);
        guest.set32(out, ZONEATTRIBUTES.SIZE);
        guest.writeWide(out + ZONEATTRIBUTES.szDisplayName, known.name, PATH_UNITS);
        guest.writeWide(out + ZONEATTRIBUTES.szDescription, known.about, DESCRIPTION_UNITS);
        guest.writeWide(out + ZONEATTRIBUTES.szIconPath, known.icon, PATH_UNITS);
        guest.set32s(out + ZONEATTRIBUTES.dwTemplateMinLevel, known.levels);
        return S_OK;
    };
    /** @param {any} _ @param {number[]} args */
    const policy = (_, [zone, , out, size])=>{
        if (out === 0 || size < 4)
        {
            return E_INVALIDARG;
        }
        if (!ZONES[zone])
        {
            return E_FAIL;
        }
        guest.set32(out, policyOf(zone));
        return S_OK;
    };
    /** No protection is off, for a zone or for them all. @param {number[]} outs */
    const secure = outs=>{
        outs.forEach(out=>out !== 0 && guest.set32(out, 0));
        return S_OK;
    };

    const methods = [
        { name: 'GetZoneAttributes', invoke: attributes,
            sig: 'HRESULT GetZoneAttributes(DWORD dwZone, ZONEATTRIBUTES *pZoneAttributes)' },
        { name: 'SetZoneAttributes', invoke: refused('SetZoneAttributes', unkept),
            sig: 'HRESULT SetZoneAttributes(DWORD dwZone, ZONEATTRIBUTES *pZoneAttributes)' },
        { name: 'GetZoneCustomPolicy',
            invoke: refused('GetZoneCustomPolicy', 'no zone has a policy of a program\'s own'),
            sig: 'HRESULT GetZoneCustomPolicy(DWORD dwZone, REFGUID guidKey, BYTE **ppPolicy, '
                + 'DWORD *pcbPolicy, URLZONEREG urlZoneReg)' },
        { name: 'SetZoneCustomPolicy', invoke: refused('SetZoneCustomPolicy', unkept),
            sig: 'HRESULT SetZoneCustomPolicy(DWORD dwZone, REFGUID guidKey, BYTE *pPolicy, '
                + 'DWORD cbPolicy, URLZONEREG urlZoneReg)' },
        { name: 'GetZoneActionPolicy', invoke: policy,
            sig: 'HRESULT GetZoneActionPolicy(DWORD dwZone, DWORD dwAction, BYTE *pPolicy, '
                + 'DWORD cbPolicy, URLZONEREG urlZoneReg)' },
        { name: 'SetZoneActionPolicy', invoke: refused('SetZoneActionPolicy', unkept),
            sig: 'HRESULT SetZoneActionPolicy(DWORD dwZone, DWORD dwAction, BYTE *pPolicy, '
                + 'DWORD cbPolicy, URLZONEREG urlZoneReg)' },
        { name: 'PromptAction', invoke: refused('PromptAction', 'nobody is asked'),
            sig: 'HRESULT PromptAction(DWORD dwAction, HWND hwndParent, LPCWSTR pwszUrl, '
                + 'LPCWSTR pwszText, DWORD dwPromptFlags)' },
        { name: 'LogAction', invoke: refused('LogAction', 'no log is kept'),
            sig: 'HRESULT LogAction(DWORD dwAction, LPCWSTR pwszUrl, LPCWSTR pwszText, '
                + 'DWORD dwLogFlags)' },
        { name: 'CreateZoneEnumerator',
            sig: 'HRESULT CreateZoneEnumerator(DWORD *pdwEnum, DWORD *pdwCount, DWORD dwFlags)',
            invoke: (/** @type {any} */ _, /** @type {number[]} */ [out, count, flags])=>{
                if (out === 0 || count === 0 || flags !== 0)
                {
                    return E_INVALIDARG;
                }
                enumerators.add(++last);
                guest.set32(out, last);
                guest.set32(count, ZONES.length);
                return S_OK;
            } },
        { name: 'GetZoneAt',
            sig: 'HRESULT GetZoneAt(DWORD dwEnum, DWORD dwIndex, DWORD *pdwZone)',
            invoke: (/** @type {any} */ _, /** @type {number[]} */ [enumerator, index, out])=>{
                if (out === 0 || !enumerators.has(enumerator) || !ZONES[index])
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, index);
                return S_OK;
            } },
        { name: 'DestroyZoneEnumerator', sig: 'HRESULT DestroyZoneEnumerator(DWORD dwEnum)',
            invoke: (/** @type {any} */ _, /** @type {number[]} */ [enumerator])=>
                (enumerators.delete(enumerator) ? S_OK : E_INVALIDARG) },
        { name: 'CopyTemplatePoliciesToZone', invoke: refused('CopyTemplatePoliciesToZone', unkept),
            sig: 'HRESULT CopyTemplatePoliciesToZone(DWORD dwTemplate, DWORD dwZone, '
                + 'DWORD dwReserved)' },
    ];
    const extended = [...methods,
        { name: 'GetZoneActionPolicyEx', invoke: policy,
            sig: 'HRESULT GetZoneActionPolicyEx(DWORD dwZone, DWORD dwAction, BYTE *pPolicy, '
                + 'DWORD cbPolicy, URLZONEREG urlZoneReg, DWORD dwFlags)' },
        { name: 'SetZoneActionPolicyEx', invoke: refused('SetZoneActionPolicyEx', unkept),
            sig: 'HRESULT SetZoneActionPolicyEx(DWORD dwZone, DWORD dwAction, BYTE *pPolicy, '
                + 'DWORD cbPolicy, URLZONEREG urlZoneReg, DWORD dwFlags)' },
    ];
    const latest = [...extended,
        { name: 'GetZoneAttributesEx', invoke: attributes,
            sig: 'HRESULT GetZoneAttributesEx(DWORD dwZone, ZONEATTRIBUTES *pZoneAttributes, '
                + 'DWORD dwFlags)' },
        { name: 'GetZoneSecurityState',
            sig: 'HRESULT GetZoneSecurityState(DWORD dwZoneIndex, BOOL fRespectPolicy, '
                + 'LPDWORD pdwState, BOOL *pfPolicyEncountered)',
            invoke: (/** @type {any} */ _, /** @type {number[]} */ [, , ...outs])=>secure(outs) },
        { name: 'GetIESecurityState',
            sig: 'HRESULT GetIESecurityState(BOOL fRespectPolicy, LPDWORD pdwState, '
                + 'BOOL *pfPolicyEncountered, BOOL fNoCache)',
            invoke: (/** @type {any} */ _, /** @type {number[]} */ [, state, policed])=>
                secure([state, policed]) },
        { name: 'FixUnsecureSettings', sig: 'HRESULT FixUnsecureSettings(void)',
            invoke: ()=>S_OK },
    ];
    return { interfaces: [
        { id: IID_IINTERNETZONEMANAGER, methods },
        { id: IID_IINTERNETZONEMANAGEREX, methods: extended },
        { id: IID_IINTERNETZONEMANAGEREX2, methods: latest },
    ] };
}

/** @param {SecurityHost} host */
export const createZoneManager = host=>({
    CoInternetCreateZoneManager: {
        sig: 'HRESULT CoInternetCreateZoneManager(IServiceProvider *pSP, '
            + 'IInternetZoneManager **ppZM, DWORD dwReserved)',
        /** @param {number[]} args */
        handler: ([, out])=>{
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            const pointer = host.vtables.publish(host.makeObject(CLSID_INTERNET_ZONE_MANAGER,
                zoneManagerClass(host)), IID_IINTERNETZONEMANAGER);
            host.guest.setPtr(out, pointer);
            return pointer === 0 ? E_OUTOFMEMORY : S_OK;
        },
    },
});
