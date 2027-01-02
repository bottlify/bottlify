/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { describe } from '../common/com-interface.js';
import { frameOf } from '../user32/frame.js';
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
const WM_SIZE = 0x05;
const SIZE_MINIMIZED = 1;
const SM_CXMIN = [28];
const SM_CYMIN = [29];
const WM_PAINT = 0x0f;
const WM_CLOSE = 0x10;
const WM_NCDESTROY = 0x82;
const CLASS = 'ActiveMovie Window';
const WM_SETCURSOR = 0x20;
const WM_MOUSEACTIVATE = 0x21;
const WM_NCLBUTTONDOWN = 0xa1;
const WM_NCMBUTTONDBLCLK = 0xa9;
const WM_KEYDOWN = 0x100;
const WM_KEYUP = 0x101;
const WM_MOUSEMOVE = 0x200;
const WM_MBUTTONDBLCLK = 0x209;
const HTCLIENT = 1;
const NO_CURSOR = [0];

/** @typedef {import('./filter.js').Windows} Windows */
/** @typedef {import('./filter.js').Filter} Filter */

/**
 * Closing the film hides its window but leaves it with the renderer for the next run.
 * @param {import('./filter.js').FilterHost} host
 * @param {(filter: Filter) => Promise<void>} closed
 * @param {(filter: Filter) => Promise<void> | null} paint  its picture, or null where it has none
 */
export function rendererWindows(host, closed, paint){
    const { guest } = host;
    const rectLayout = RECT.at(guest.pointerSize);
    /** @type {Map<number, Filter>} */
    const owners = new Map();
    /** @type {Windows | null} */
    let windows = null;
    /** @type {import('../user32/controls.js').ControlProcedure} */
    const procedure = (record, message, thread)=>{
        const hwnd = record.hwnd;
        const filter = owners.get(hwnd);
        if (filter && message.message === WM_SIZE && message.wParam !== SIZE_MINIMIZED)
        {
            const { video } = filter.state2;
            video.clientWidth = message.lParam & 0xffff;
            video.clientHeight = message.lParam >>> 16;
        }
        const drain = filter?.state2.window.MessageDrain;
        const code = message.message;
        if (drain && drain !== hwnd && (code === WM_MOUSEACTIVATE
            || (code >= WM_NCLBUTTONDOWN && code <= WM_NCMBUTTONDBLCLK)
            || code === WM_KEYDOWN || code === WM_KEYUP
            || (code >= WM_MOUSEMOVE && code <= WM_MBUTTONDBLCLK)))
        {
            windows?.controls.post?.({ hwnd: drain, message: code,
                wParam: message.wParam, lParam: message.lParam });
            return 0;
        }
        if (filter && message.message === WM_SETCURSOR && (message.lParam & 0xffff) === HTCLIENT
            && filter.state2.window.hiddenCursor)
        {
            windows?.user?.('SetCursor', NO_CURSOR);
            return 1;
        }
        if (filter && message.message === WM_CLOSE)
        {
            return close(hwnd, filter);
        }
        const painted = filter && message.message === WM_PAINT ? paint(filter) : null;
        if (painted)
        {
            return painted.then(()=>0);
        }
        if (filter && message.message === WM_NCDESTROY)
        {
            owners.delete(hwnd);
            filter.state2.hwnd = 0;
        }
        return windows?.controls.defWindowProc(record, message, thread) ?? 0;
    };

    /** @param {number} hwnd @param {Filter} filter */
    const close = async(hwnd, filter)=>{
        await windows?.controls.show?.(hwnd, 0);
        await closed(filter);
        return 0;
    };

    /** @param {Filter} filter */
    const open = async filter=>{
        if (!windows)
        {
            windows = host.windows?.() ?? null;
            windows?.register({ name: CLASS, procedure });
        }
        const thread = host.currentThread();
        const w = filter.state2.window;
        const hwnd = await windows?.controls.popup?.(CLASS, {
            x: w.Left, y: w.Top, width: w.Width || 320, height: w.Height || 240,
        }, w.Owner, w.WindowStyleEx, w.WindowStyle, thread);
        if (hwnd)
        {
            if (filter.state2.destroyed)
            {
                await windows?.controls.destroy?.(hwnd);
                return;
            }
            const controls = windows?.controls;
            if (controls?.send)
            {
                const text = host.allocate((CLASS.length + 1) * 2);
                if (text)
                {
                    try
                    {
                        guest.writeWide(text, CLASS);
                        await controls.send(hwnd, 0x0c, 0, text, thread, true);
                    }
                    finally
                    {
                        host.free(text);
                    }
                }
            }
            owners.set(hwnd, filter);
            filter.state2.hwnd = hwnd;
        }
    };
    /** @param {Filter} filter */
    const ensure = async filter=>{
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
        return state.hwnd ? S_OK : E_FAIL;
    };
    /** @param {Filter} filter @param {number} out */
    const handle = async(filter, out)=>{
        if (!out)
        {
            return E_POINTER;
        }
        const hr = await ensure(filter);
        guest.setPtr(out, filter.state2.hwnd);
        return hr;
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
    /** @param {Filter} filter */
    const show = async filter=>{
        const state = filter.state2;
        if (state.hwnd && state.window.AutoShow && !state.aborted)
        {
            await windows?.controls.show?.(state.hwnd, 1);
        }
    };
    /** @param {Filter} filter */
    const connect = async filter=>{
        const hr = await ensure(filter);
        const { hwnd, video } = filter.state2;
        const controls = windows?.controls;
        const record = controls?.live?.(hwnd);
        if (hr === S_OK && record && controls?.move)
        {
            // The window can predate the connection, through IOverlay.
            const frame = frameOf(record.style, record.exStyle);
            const user = windows?.user;
            const width = Math.max(video.width + frame.edge * 2,
                user ? await user('GetSystemMetrics', SM_CXMIN) : 0);
            const height = Math.max(video.height + frame.edge * 2 + frame.caption,
                user ? await user('GetSystemMetrics', SM_CYMIN) : 0);
            await controls.move(hwnd, record.x, record.y, width, height);
        }
        return hr;
    };
    return { overlay, destroy, connect, show };
}
