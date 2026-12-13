/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * dwmapi -- the Desktop Window Manager's client library, on a desktop with no
 * compositor.
 *
 * Nothing composites this desktop: a window's pixels go straight to the
 * canvas. So every call answers the way Windows answers with composition
 * off (Vista basic, or 7 with Aero disabled): DwmIsCompositionEnabled says
 * FALSE and the calls that need a compositor return
 * DWM_E_COMPOSITIONDISABLED, which a program reads as "time frames another
 * way" and does.
 */

const S_OK = 0;
const E_INVALIDARG = 0x80070057;
export const DWM_E_COMPOSITIONDISABLED = 0x80263001;

/**
 * @param {{ writeMemory: (address: number, bytes: Uint8Array) => void }} host
 */
export function createDwmapiFunctions(host){
    const disabled = { argBytes: 0, handler: ()=>DWM_E_COMPOSITIONDISABLED };
    return {
        /** HRESULT DwmIsCompositionEnabled(BOOL *pfEnabled) */
        DwmIsCompositionEnabled: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([out])=>{
                if ((out >>> 0) === 0)
                {
                    return E_INVALIDARG;
                }
                host.writeMemory(out >>> 0, new Uint8Array(4));
                return S_OK;
            },
        },

        /** HRESULT DwmGetCompositionTimingInfo(HWND hwnd, DWM_TIMING_INFO *pTimingInfo) */
        DwmGetCompositionTimingInfo: { ...disabled, argBytes: 8 },

        /** HRESULT DwmFlush(void) */
        DwmFlush: { ...disabled, argBytes: 0 },

        /** HRESULT DwmEnableComposition(UINT uCompositionAction): turning it off is already so. */
        DwmEnableComposition: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([action])=>((action >>> 0) === 0 ? S_OK : DWM_E_COMPOSITIONDISABLED),
        },

        /** HRESULT DwmEnableMMCSS(BOOL fEnableMMCSS): scheduling hints, accepted. */
        DwmEnableMMCSS: { argBytes: 4, handler: ()=>S_OK },
    };
}
