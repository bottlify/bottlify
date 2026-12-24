/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { describe } from '../common/com-interface.js';
import { side } from './video.js';
import { RECT } from '../../../system/layout.js';

const IID_IOVERLAY = '{56A868A1-0AD4-11CE-B03A-0020AF0BA770}';
const OVERLAY = [
    'HRESULT GetPalette(DWORD *pcColors, PALETTEENTRY **ppPalette)',
    'HRESULT SetPalette(DWORD cColors, PALETTEENTRY *pPalette)',
    'HRESULT GetDefaultColorKey(COLORKEY *pColorKey)',
    'HRESULT GetColorKey(COLORKEY *pColorKey)',
    'HRESULT SetColorKey(COLORKEY *pColorKey)',
    'HRESULT GetWindowHandle(HWND *pWindow)',
    'HRESULT GetClipList(RECT *pSourceRect, RECT *pDestRect, RGNDATA **ppRgnData)',
    'HRESULT GetVideoPosition(RECT *pSourceRect, RECT *pDestRect)',
    'HRESULT Advise(IOverlayNotify *pOverlayNotify, DWORD dwInterests)',
    'HRESULT Unadvise(void)',
];
const S_OK = 0;
const E_POINTER = 0x80004003;
const E_FAIL = 0x80004005;
const VFW_E_NOT_CONNECTED = 0x80040209;
const WM_CLOSE = 0x10;
const WM_NCDESTROY = 0x82;
const CLASS = 'ActiveMovie Window';
const WS_OVERLAPPEDWINDOW = 0x00cf0000;

/** @typedef {import('./filter.js').Windows} Windows */
/** @typedef {import('./filter.js').Filter} Filter */

/**
 * Closing the film hides its window but leaves it with the renderer for the next run.
 * @param {import('./filter.js').FilterHost} host
 * @param {(filter: Filter) => Promise<void>} closed
 */
export function rendererWindows(host, closed){
    const { guest } = host;
    const rectLayout = RECT.at(guest.pointerSize);
    /** @type {Map<number, Filter>} */
    const owners = new Map();
    /** @type {Windows | null} */
    let windows = null;
    /** @type {import('../user32/controls.js').ControlProcedure} */
    const procedure = async(record, message, thread)=>{
        const hwnd = record.hwnd;
        const filter = owners.get(hwnd);
        if (filter && message.message === WM_CLOSE)
        {
            await windows?.controls.show?.(hwnd, 0);
            await closed(filter);
            return 0;
        }
        if (filter && message.message === WM_NCDESTROY)
        {
            owners.delete(hwnd);
            filter.state2.hwnd = 0;
        }
        return windows?.controls.defWindowProc(record, message, thread) ?? 0;
    };

    /** @param {Filter} filter */
    const open = async filter=>{
        if (!windows)
        {
            windows = host.windows?.() ?? null;
            windows?.register({ name: CLASS, procedure });
        }
        const { video } = filter.state2;
        const hwnd = await windows?.controls.popup?.(CLASS, {
            x: 0, y: 0, width: video.width || 320, height: video.height || 240,
        }, 0, 0, WS_OVERLAPPEDWINDOW, host.currentThread());
        if (hwnd)
        {
            if (filter.state2.destroyed)
            {
                await windows?.controls.destroy?.(hwnd);
                return;
            }
            owners.set(hwnd, filter);
            filter.state2.hwnd = hwnd;
        }
    };
    /** @param {Filter} filter @param {number} out */
    const handle = async(filter, out)=>{
        if (!out)
        {
            return E_POINTER;
        }
        const state = filter.state2;
        if (!state.hwnd)
        {
            try
            {
                state.opening ??= open(filter);
                await state.opening;
            }
            finally
            {
                state.opening = null;
            }
        }
        guest.setPtr(out, state.hwnd);
        return state.hwnd ? S_OK : E_FAIL;
    };
    /** @param {Filter} filter */
    const destroy = filter=>{
        filter.state2.destroyed = true;
        const hwnd = filter.state2.hwnd;
        if (hwnd)
        {
            filter.state2.hwnd = 0;
            owners.delete(hwnd);
            void windows?.controls.destroy?.(hwnd);
        }
    };
    /** @param {import('./video.js').Video} v @param {number[]} rect @param {number} at */
    const rectangle = (v, rect, at)=>{
        const left = side(v, rect, 0);
        const top = side(v, rect, 1);
        guest.set32(at + rectLayout.left, left);
        guest.set32(at + rectLayout.top, top);
        guest.set32(at + rectLayout.right, left + side(v, rect, 2));
        guest.set32(at + rectLayout.bottom, top + side(v, rect, 3));
    };
    /** @param {Filter} filter */
    const overlay = filter=>describe(IID_IOVERLAY, OVERLAY, {
        GetWindowHandle: (_, [out])=>handle(filter, out),
        GetVideoPosition: (_, [source, destination])=>{
            if (!source || !destination)
            {
                return E_POINTER;
            }
            const { video } = filter.state2;
            if (!video.width)
            {
                return VFW_E_NOT_CONNECTED;
            }
            rectangle(video, video.source, source);
            rectangle(video, video.destination, destination);
            return S_OK;
        },
    });
    return { overlay, destroy };
}
