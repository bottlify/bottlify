/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each of the engine's libraries is made of, brought when a process first
 * loads it (`lazy-libraries.js`): its code, the libraries its functions call
 * at once - held to the code by tools/checks/check-library-needs.mjs - and the
 * numbers its exports are imported by. A library not here is made of what
 * every process has: kernel32, ntdll, msvcrt, advapi32, user32 and gdi32.
 */

/**
 * What a library is made of: `code`, its import; `needs`, the libraries its functions
 * call at once, brought with it; `ordinals`, the numbers its exports are imported by;
 * `classes`, the COM classes its making registers, by which a program may ask for it
 * without loading it; `since`, the first Windows with those, by its number (5.1 is XP).
 *
 * @typedef {{ code?: () => Promise<any>, needs?: readonly string[],
 *     ordinals?: (code: any) => Record<number, string>,
 *     classes?: readonly string[], since?: number }} LibraryCode
 */

/**
 * Several modules as one, for a library written in more than one.
 *
 * @template A, B
 * @template [C={}]
 * @template [D={}]
 * @param {[Promise<A>, Promise<B>, Promise<C>?, Promise<D>?]} modules
 * @returns {Promise<A & B & C & D>}
 */
const together = async(...modules)=>Object.assign({}, ...await Promise.all(modules));

/** The versions of D3DX a program imports by name: one library's code under each. */
export const D3DX9_VERSIONS = Array.from({ length: 20 }, (_, i)=>24 + i);
export const D3DX10_VERSIONS = Array.from({ length: 11 }, (_, i)=>33 + i);
export const D3DX11_VERSIONS = [42, 43];
const d3dx9 = ()=>import('./d3dx9/functions.js');
const d3dx10 = ()=>together(d3dx9(), import('./d3dx10/functions.js'));
const d3dx11 = ()=>import('./d3dx11/functions.js');
const steamclient = ()=>import('./steamclient/functions.js');
/** The C runtime of Visual C++ 2005 and 2008, and its C++ library, 2003's too. */
const msvcr80 = ()=>import('./msvcrt/msvcr80.js');
const msvcp80 = ()=>import('./msvcrt/msvcp80.js');

/** The filter graph, its mappers, clock, enumerator and filters (`quartz/interfaces.js`). */
const QUARTZ_CLASSES = [
    '{E436EBB3-524F-11CE-9F53-0020AF0BA770}',
    '{E436EBB8-524F-11CE-9F53-0020AF0BA770}',
    '{CDA42200-BD88-11D0-BD4E-00A0C911CE86}',
    '{E436EBB2-524F-11CE-9F53-0020AF0BA770}',
    '{E436EBB1-524F-11CE-9F53-0020AF0BA770}',
    '{62BE5D10-60EB-11D0-BD3B-00A0C911CE86}',
    '{4315D437-5B8C-11D0-BD3B-00A0C911CE86}',
    '{1E651CC0-B199-11D0-8212-00C04FC32C45}',
    '{E436EBB5-524F-11CE-9F53-0020AF0BA770}',
    '{060AF76C-68DD-11D0-8FC1-00C04FD9189D}',
    '{70E102B0-5556-11CE-97C0-00AA0055595A}',
    '{79376820-07D0-11CF-A24D-0020AFD79767}',
    '{E30629D1-27E5-11CE-875D-00608CB78066}',
    '{C1F400A4-3F08-11D3-9F0B-006008039E37}',
    '{D51BD5A1-7548-11CF-A520-0080C77EF58A}',
    '{1B544C20-FD0B-11CE-8C63-00AA0044B51E}',
    '{1643E180-90F5-11CE-97D5-00AA0055595A}',
    '{6A08CF80-0E18-11CF-A24D-0020AFD79767}',
    '{CF49D4E0-1115-11CE-B03A-0020AF0BA770}',
];

/** @satisfies {Readonly<Record<string, LibraryCode>>} */
const OWN_CODE = {
    'ADVPACK.dll': {
        code: ()=>import('./advpack/functions.js'),
    },
    'authz.dll': {
        code: ()=>import('./authz/functions.js'),
        needs: ['ADVAPI32.dll'],
    },
    'AVIFIL32.dll': {
        code: ()=>import('./avifil32/functions.js'),
    },
    'bcrypt.dll': {
        code: ()=>import('./bcrypt/functions.js'),
    },
    'bcryptprimitives.dll': {
        code: ()=>import('./bcrypt/functions.js'),
    },
    'CABINET.dll': {
        code: ()=>together(
            import('./cabinet/functions.js'),
            import('./cabinet/ordinals.js')),
        ordinals: (/** @type {any} */ code)=>code.CABINET_ORDINALS,
    },
    'CFGMGR32.dll': {
        code: ()=>import('./cfgmgr32/functions.js'),
    },
    'combase.dll': {
        code: ()=>import('./combase/functions.js'),
    },
    'COMCTL32.dll': {
        code: ()=>import('./comctl32/library.js'),
        ordinals: (/** @type {any} */ code)=>code.COMCTL32_ORDINALS,
    },
    'COMDLG32.dll': {
        code: ()=>import('./comdlg32/functions.js'),
    },
    'CRYPT32.dll': {
        code: ()=>together(
            import('./crypt32/functions.js'),
            import('./wintrust/roots.js')),
    },
    'DBGHELP.dll': {
        code: ()=>import('./dbghelp/functions.js'),
    },
    'dhcpcsvc.dll': {
        code: ()=>import('./winhttp/functions.js'),
    },
    'DPLAYX.dll': {
        code: ()=>import('./dplayx/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.DPLAYX_ORDINALS,
        classes: ['{D1EB6D20-8923-11D0-9D97-00A0C90A43CB}',
            '{2FE8F810-B2A5-11D0-A787-0000F803ABFC}'],
    },
    'DPNHPAST.dll': {
        code: ()=>import('./dpnhpast/functions.js'),
    },
    'DSETUP.dll': {
        code: ()=>import('./dsetup/functions.js'),
    },
    'dwmapi.dll': {
        code: ()=>import('./display/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.DWMAPI_ORDINALS,
    },
    'DWrite.dll': {
        code: ()=>import('./dwrite/functions.js'),
    },
    'dxva2.dll': {
        code: ()=>import('./dxva2/functions.js'),
    },
    'faultrep.dll': {
        code: ()=>import('./faultrep/functions.js'),
    },
    'gdiplus.dll': {
        code: ()=>import('./gdiplus/functions.js'),
    },
    'HID.DLL': {
        code: ()=>import('./hid/functions.js'),
    },
    'HTTPAPI.dll': {
        code: ()=>import('./httpapi/functions.js'),
    },
    'ieframe.dll': {
        code: ()=>import('./ieframe/functions.js'),
        needs: ['ole32.dll'],
        classes: ['{8856F961-340A-11D0-A96B-00C04FD705A2}',
            '{EAB22AC3-30C1-11CF-A7EB-0000C05BAE0B}'],
    },
    'IMAGEHLP.dll': {
        code: ()=>import('./dbghelp/image-certificates.js'),
        needs: ['DBGHELP.dll'],
    },
    'IMM32.dll': {
        code: ()=>import('./imm32/functions.js'),
    },
    'DNSAPI.dll': {
        code: ()=>together(
            import('./wsock32/names.js'),
            import('./dnsapi/functions.js')),
    },
    'IPHLPAPI.dll': {
        code: ()=>together(
            import('./wsock32/functions.js'),
            import('./iphlpapi/functions.js')),
    },
    'libcef.dll': {
        code: ()=>import('./libcef/functions.js'),
    },
    'loadperf.dll': {
        code: ()=>import('./loadperf/functions.js'),
    },
    'LZ32.dll': {
        code: ()=>import('./lz32/functions.js'),
    },
    'MPR.dll': {
        code: ()=>import('./mpr/functions.js'),
    },
    'MSACM32.dll': {
        code: ()=>import('./msacm32/functions.js'),
    },
    'msdmo.dll': {
        code: ()=>import('./msdmo/functions.js'),
    },
    'MSI.dll': {
        code: ()=>together(
            import('./msi/functions.js'),
            import('./msi/ordinals.js')),
        ordinals: (/** @type {any} */ code)=>code.MSI_ORDINALS,
    },
    'MSPATCHA.dll': {
        code: ()=>import('./mspatcha/functions.js'),
    },
    'CRTDLL.dll': {
        code: ()=>import('./msvcrt/crtdll.js'),
    },
    'MSVCIRT.dll': {
        code: ()=>import('./msvcirt/functions.js'),
    },
    'MSVCP60.dll': {
        code: ()=>import('./msvcrt/msvcp60.js'),
    },
    'MSVCP71.dll': {
        code: msvcp80,
    },
    'MSVCP80.dll': {
        code: msvcp80,
        needs: ['MSVCR80.dll'],
    },
    'MSVCP90.dll': {
        code: msvcp80,
        needs: ['MSVCR90.dll'],
    },
    'MSVCP120.dll': {
        code: ()=>import('./msvcrt/msvcp120.js'),
        needs: ['MSVCR120.dll'],
    },
    'MSVCR80.dll': {
        code: msvcr80,
    },
    'MSVCR90.dll': {
        code: msvcr80,
    },
    'MSVCR120.dll': {
        code: ()=>import('./msvcrt/msvcr120.js'),
    },
    'MSVFW32.dll': {
        code: ()=>import('./msvfw32/functions.js'),
    },
    'ncrypt.dll': {
        code: ()=>import('./secur32/functions.js'),
    },
    'NETAPI32.dll': {
        code: ()=>together(
            import('./offline/functions.js'),
            import('./netapi32/workstation.js')),
    },
    'nvapi.dll': {
        code: ()=>import('./nvapi/functions.js'),
    },
    'nvapi64.dll': {
        code: ()=>import('./nvapi/functions.js'),
    },
    'ODBC32.dll': {
        code: ()=>import('./odbc32/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.ODBC32_ORDINALS,
    },
    'ole32.dll': {
        code: ()=>together(
            import('./ole32/functions.js'),
            import('./ole32/objects.js')),
        needs: ['OLEAUT32.dll'],
        classes: [
            '{0002E005-0000-0000-C000-000000000046}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0010}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0011}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0012}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0013}',
            '{00000304-0000-0000-C000-000000000046}',
            '{00000303-0000-0000-C000-000000000046}',
            '{0000031A-0000-0000-C000-000000000046}',
            '{00000306-0000-0000-C000-000000000046}',
            '{00000305-0000-0000-C000-000000000046}',
            '{00000309-0000-0000-C000-000000000046}',
            '{00000327-0000-0000-C000-000000000046}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0022}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0021}',
            '{7B5B0B8E-1F8C-4B36-9D1C-2A6D4E4B0020}',
        ],
    },
    'OLEACC.dll': {
        code: ()=>import('./oleacc/functions.js'),
    },
    'OLEAUT32.dll': {
        code: ()=>import('./oleaut32/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.OLEAUT32_ORDINALS,
        needs: ['ole32.dll'],
    },
    'OLEDLG.dll': {
        code: ()=>import('./oledlg/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.OLEDLG_ORDINALS,
    },
    'OLEPRO32.dll': {
        code: ()=>import('./oleaut32/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.OLEPRO32_ORDINALS,
        needs: ['OLEAUT32.dll'],
    },
    'pdh.dll': {
        code: ()=>import('./power/functions.js'),
    },
    'POWRPROF.dll': {
        code: ()=>import('./power/functions.js'),
    },
    'propsys.dll': {
        code: ()=>import('./propsys/functions.js'),
        needs: ['OLEAUT32.dll'],
    },
    'RPCRT4.dll': {
        code: ()=>import('./rpcrt4/functions.js'),
    },
    'Secur32.dll': {
        code: ()=>import('./secur32/functions.js'),
    },
    'SensApi.dll': {
        code: ()=>import('./offline/functions.js'),
    },
    'SETUPAPI.dll': {
        code: ()=>import('./setupapi/functions.js'),
    },
    'SFC.dll': {
        code: ()=>import('./sfc/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.SFC_ORDINALS,
    },
    'SHCORE.dll': {
        code: ()=>import('./display/functions.js'),
        needs: ['SHLWAPI.dll', 'SHELL32.dll'],
    },
    'SHELL32.dll': {
        code: ()=>import('./shell32/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.SHELL32_ORDINALS,
        needs: ['SHLWAPI.dll'],
        classes: [
            '{00021400-0000-0000-C000-000000000046}',
        ],
    },
    'SHLWAPI.dll': {
        code: ()=>together(
            import('./shlwapi/functions.js'),
            import('./shlwapi/unknown.js'),
            import('./shlwapi/forwards.js')),
        ordinals: (/** @type {any} */ code)=>({ ...code.SHLWAPI_ORDINALS, ...code.UNKNOWN_ORDINALS }),
        needs: ['ole32.dll'],
    },
    'SYSSETUP.dll': {
        code: ()=>import('./syssetup/functions.js'),
    },
    'TAPI32.dll': {
        code: ()=>import('./offline/functions.js'),
    },
    'ucrtbase.dll': {
        code: ()=>import('./msvcrt/ucrtbase.js'),
        needs: ['MSVCR80.dll'],
    },
    'UIAutomationCore.dll': {
        code: ()=>import('./uiautomationcore/functions.js'),
    },
    'urlmon.dll': {
        code: ()=>together(
            import('./urlmon/functions.js'),
            import('./urlmon/monikers.js'),
            import('./urlmon/security.js'),
            import('./ole32/objects.js')),
        needs: ['SHLWAPI.dll', 'ole32.dll'],
    },
    'UXTHEME.dll': {
        code: ()=>import('./uxtheme/functions.js'),
    },
    'VERSION.dll': {
        code: ()=>import('./version/functions.js'),
    },
    'windowscodecs.dll': {
        code: ()=>import('./windowscodecs/functions.js'),
        classes: [
            '{CACAF262-9370-4615-A13B-9F5539DA4C0A}',
            '{317D06E8-5F24-433D-BDF7-79CE68D8ABC2}',
            '{1A3F11DC-B514-4B17-8C5F-2154513852F1}',
            '{6B462062-7CBF-400D-9FDB-813DD10F2778}',
            '{389EA17B-5078-4CDE-B6EF-25C15175C751}',
            '{C61BFCDF-2E0F-4AAD-A8D7-E06BAFEBCDFE}',
            '{9456A480-E88B-43EA-9E73-0B2D9B71B1CA}',
            '{381DDA3C-9CE9-4834-A23E-1F98F8FC52BE}',
            '{B54E85D9-FE23-499F-8B88-6ACEA713752B}',
        ],
    },
    'WINHTTP.dll': {
        code: ()=>import('./winhttp/functions.js'),
    },
    'WININET.dll': {
        code: ()=>import('./wininet/functions.js'),
    },
    'WINMM.dll': {
        code: ()=>import('./winmm/mmio.js'),
    },
    'WINSPOOL.DRV': {
        code: ()=>import('./winspool/functions.js'),
    },
    'WINTRUST.dll': {
        code: ()=>import('./wintrust/functions.js'),
        needs: ['CRYPT32.dll'],
    },
    'WTSAPI32.dll': {
        code: ()=>together(
            import('./display/functions.js'),
            import('./offline/functions.js')),
    },
    'mfplat.dll': {
        code: ()=>import('./mfplat/functions.js'),
        needs: ['ole32.dll'],
    },
    'mfreadwrite.dll': {
        code: ()=>import('./mfreadwrite/functions.js'),
        classes: ['{48E2ED0F-98C2-4A37-BED5-166312DDD83F}'],
    },
    'mscoree.dll': {
        code: ()=>import('./mscoree/functions.js'),
        ordinals: (/** @type {any} */ code)=>code.MSCOREE_ORDINALS,
    },
    'RICHED20.DLL': {
        code: ()=>import('./riched/libraries.js'),
    },
    'WSOCK32.dll': {
        code: ()=>together(import('./wsock32/functions.js'), import('./wsock32/constants.js')),
        ordinals: (/** @type {any} */ code)=>code.WSOCK32_ORDINALS,
    },
    'WS2_32.dll': {
        code: ()=>together(import('./wsock32/functions.js'), import('./wsock32/constants.js')),
        ordinals: (/** @type {any} */ code)=>code.WS2_32_ORDINALS,
    },
    'MSWSOCK.dll': {
        code: ()=>import('./wsock32/functions.js'),
    },
    'shdocvw.dll': { needs: ['ieframe.dll'] },
    'SHFOLDER.dll': { needs: ['SHELL32.dll'] },
    // The Steam client's, one name a width.
    'steamclient.dll': { code: steamclient },
    'steamclient64.dll': { code: steamclient },
    // The servers of COM classes with no library a program loads.
    'quartz.dll': {
        code: ()=>together(import('./quartz/graph.js'), import('./devenum/devenum.js'),
            import('./msdmo/functions.js')),
        needs: ['MSVFW32.dll', 'MSACM32.dll', 'ole32.dll'],
        classes: QUARTZ_CLASSES,
    },
    'wbemprox.dll': {
        code: ()=>import('./ole32/wbem.js'),
        classes: ['{4590F811-1D3A-11D0-891F-00AA004B2E24}'],
    },
    'dxdiagn.dll': {
        code: ()=>import('./ole32/dxdiag.js'),
        classes: ['{A65B8071-3BFE-4213-9A5B-491DA4461CA7}'],
    },
    'MMDevAPI.dll': {
        code: ()=>import('./ole32/mmdevapi.js'),
        since: 6,
        classes: ['{BCDE0395-E52F-467C-8E3D-C4579291692E}'],
    },
    // The firewall's manager came with XP's second service pack, the machine's XP has the third.
    'hnetcfg.dll': {
        code: ()=>import('./hnetcfg/functions.js'),
        needs: ['OLEAUT32.dll'],
        since: 5.1,
        classes: ['{304CE942-6E39-40D8-943A-B913C40C9CD4}',
            '{EC9846B3-2762-4A6B-A214-6ACB603462D2}', '{0CA545C6-37AD-4A6C-BF92-9F7610067EF5}'],
    },
    'gameux.dll': {
        code: ()=>import('./gameux/functions.js'),
        since: 6,
        classes: ['{9A5EA990-3034-4D6F-9128-01F3C61022BC}'],
    },
    'jscript.dll': {
        code: ()=>import('./jscript/active-script.js'),
        needs: ['ole32.dll'],
        classes: ['{F414C260-6AC0-11CF-B6D1-00AA00BBBB58}'],
    },
    'vbscript.dll': {
        code: ()=>import('./vbscript/active-script.js'),
        needs: ['ole32.dll'],
        classes: ['{B54F3741-5B07-11CF-A4B0-00AA004A55E8}'],
    },
};

/** @type {Readonly<Record<string, LibraryCode>>} */
export const LIBRARY_CODE = Object.freeze({
    ...Object.fromEntries([
        ...D3DX9_VERSIONS.map(version=>[`d3dx9_${version}.dll`, { code: d3dx9 }]),
        ...D3DX10_VERSIONS.map(version=>[`d3dx10_${version}.dll`, { code: d3dx10 }]),
        ...D3DX11_VERSIONS.map(version=>[`d3dx11_${version}.dll`, { code: d3dx11 }]),
    ]),
    ...OWN_CODE,
});

/**
 * What a library's maker is given: the modules its code is.
 *
 * @template {string} N
 * @typedef {N extends keyof typeof OWN_CODE
 *     ? typeof OWN_CODE[N] extends { code: () => Promise<infer C> } ? C : any : any} CodeOf
 */
