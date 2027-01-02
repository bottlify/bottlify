/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { goOn } from '../after-wait.js';
import { WS_CHILD, WS_VISIBLE, WS_DISABLED } from '../user32/frame.js';
import { describe } from '../common/com-interface.js';
import { dispatch } from './automation.js';
import { IID_IVIDEO_WINDOW, IVIDEO_WINDOW_SLOTS } from './interfaces.js';

const S_OK = 0;
const E_POINTER = 0x80004003;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const E_INVALIDARG = 0x80070057;
const E_FAIL = 0x80004005;
const VFW_E_NOT_CONNECTED = 0x80040209;
const WM_MOVE = 0x03;
const WM_SYSCOLORCHANGE = 0x15;
const WM_ACTIVATEAPP = 0x1c;
const WM_DISPLAYCHANGE = 0x7e;
const WM_QUERYNEWPALETTE = 0x30f;
const WM_PALETTECHANGED = 0x311;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const SW_HIDE = 0;
const SW_SHOWNORMAL = 1;
const OATRUE = -1;
const WM_SETTEXT = 0x000c;
const WS_OVERLAPPEDWINDOW = 0x00cf0000;
const WS_CLIPCHILDREN = 0x02000000;
const WS_HSCROLL = 0x00100000;
const WS_VSCROLL = 0x00200000;
const WS_MINIMIZE = 0x20000000;
const WS_MAXIMIZE = 0x01000000;

const properties = [
    'WindowStyle', 'WindowStyleEx', 'AutoShow', 'WindowState', 'BackgroundPalette',
    'Visible', 'Left', 'Width', 'Top', 'Height', 'Owner', 'MessageDrain',
    'BorderColor', 'FullScreenMode',
];

/**
 * @typedef {{window: Record<string, number>, video: import('./video.js').Video,
 *     hwnd?: number, loaded?: boolean}} Display
 */

/** @returns {Record<string, number>} */
export function windowControls(width = 0, height = 0){
    return { ...Object.fromEntries(properties.map(name=>[name, 0])),
        AutoShow: OATRUE, Width: width, Height: height,
        WindowStyle: WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN };
}

/**
 * The graph's clip uses the same placement as a renderer. A renderer also
 * has a USER32 window which a program can move or show independently.
 * @param {import('../common/guest.js').Guest} guest
 * @param {import('./filter.js').FilterHost | undefined} host
 * @param {(state: any) => Display} of
 */
export function videoWindow(guest, host, of){
    const allocation = [0, 0];
    const freeing = [0];
    const styleArgs = [0, 0, 0];
    const parentArgs = [0, 0];

    /** @param {string} method */
    const withoutWindow = method=>{
        host?.divergence?.(method, 'the built-in player has no separate video window', 'loss');
        return S_OK;
    };

    /** @param {Display} d */
    const disconnected = d=>d.hwnd !== undefined && !d.video.header;
    /** @param {Display} d */
    const native = d=>d.hwnd ? host?.windows?.() : null;
    /** @param {Display} d */
    const read = d=>{
        const w = d.window;
        const controls = native(d)?.controls;
        const live = controls?.live?.(d.hwnd ?? 0);
        if (live)
        {
            w.Owner = live.parent ?? 0;
            w.Left = live.x;
            w.Top = live.y;
            w.Width = live.width;
            w.Height = live.height;
            w.WindowStyle = live.style;
            w.WindowStyleEx = live.exStyle;
            w.Visible = (controls?.shown?.(live) ?? (live.style & WS_VISIBLE)) ? OATRUE : 0;
            w.WindowState = !(live.style & WS_VISIBLE) ? SW_HIDE : live.style & WS_MINIMIZE ? 6
                : live.style & WS_MAXIMIZE ? 3 : 5;
        }
        return w;
    };
    /**
     * @param {Display} d @param {number} left @param {number} top
     * @param {number} width @param {number} height
     */
    const place = (d, left, top, width, height)=>{
        if (disconnected(d))
        {
            return VFW_E_NOT_CONNECTED;
        }
        if (width <= 0 || height <= 0)
        {
            return E_INVALIDARG;
        }
        const w = d.window;
        if (d.hwnd)
        {
            const moved = native(d)?.controls.move?.(d.hwnd, left, top, width, height);
            return moved instanceof Promise ? moved.then(result) : result(moved);
        }
        w.Left = left;
        w.Top = top;
        w.Width = width;
        w.Height = height;
        return S_OK;
    };
    /** @param {number | undefined} value */
    const result = value=>value ? S_OK : E_FAIL;
    /** @param {Display} d @param {number[]} args */
    const position = (d, [left, top, width, height])=>{
        if (!left || !top || !width || !height)
        {
            return E_POINTER;
        }
        if (disconnected(d))
        {
            return VFW_E_NOT_CONNECTED;
        }
        const w = read(d);
        guest.set32(left, w.Left);
        guest.set32(top, w.Top);
        guest.set32(width, w.Width);
        guest.set32(height, w.Height);
        return S_OK;
    };
    /** @param {any} state @param {number[]} args */
    const ideal = (state, [width, height])=>{
        if (!width || !height)
        {
            return E_POINTER;
        }
        const d = of(state);
        if (disconnected(d))
        {
            return VFW_E_NOT_CONNECTED;
        }
        guest.set32(width, d.video.width);
        guest.set32(height, d.video.height);
        return S_OK;
    };
    /** @type {Record<string, import('../common/com-interface.js').Method<any>>} */
    const methods = {
        ...dispatch(host, IID_IVIDEO_WINDOW),
        SetWindowPosition: (state, [left, top, width, height])=>
            place(of(state), left | 0, top | 0, width | 0, height | 0),
        GetWindowPosition: (state, args)=>position(of(state), args),
        GetRestorePosition: (state, args)=>position(of(state), args),
        GetMinIdealImageSize: ideal,
        GetMaxIdealImageSize: ideal,
        put_Caption: async(state, [caption])=>{
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            if (d.loaded && host)
            {
                // The caller can free its BSTR as soon as the setter returns.
                const bytes = caption ? guest.stringByteLength(caption, true) : 0;
                const text = bytes ? host.allocate(bytes) : 0;
                if (bytes && !text)
                {
                    return E_OUTOFMEMORY;
                }
                if (text)
                {
                    try
                    {
                        guest.copy(text, caption, bytes);
                    }
                    catch (e){
                        host.free(text);
                        throw e;
                    }
                }
                if (d.window.caption)
                {
                    host.free(d.window.caption);
                }
                d.window.caption = text;
                d.window.characters = bytes / 2;
                return S_OK;
            }
            const controls = native(d)?.controls;
            return d.hwnd && controls?.send ? result(await controls.send(d.hwnd,
                WM_SETTEXT, 0, caption, host?.currentThread(), true)) : E_NOTIMPL;
        },
        get_Caption: (state, [out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            guest.setPtr(out, 0);
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            const windows = native(d);
            const title = windows?.controls.live?.(d.hwnd ?? 0)?.title;
            if ((title === undefined && !d.loaded) || !host?.strings)
            {
                return E_NOTIMPL;
            }
            // The library may be on its way: the string is made as the caller's all the same.
            return goOn({ callerThread: host.currentThread, answering: host.answering },
                host.strings(), strings=>{
                    allocation[0] = d.window.caption || 0;
                    allocation[1] = title?.length ?? d.window.characters ?? 0;
                    const text = strings.SysAllocStringLen.handler(allocation);
                    if (!text)
                    {
                        return E_OUTOFMEMORY;
                    }
                    try
                    {
                        const caption = title ?? '';
                        for (let i = 0; i < caption.length; i++)
                        {
                            guest.set16(text + i * 2, caption.charCodeAt(i));
                        }
                        guest.setPtr(out, text);
                        return S_OK;
                    }
                    catch (e){
                        freeing[0] = text;
                        strings.SysFreeString.handler(freeing);
                        freeing[0] = 0;
                        throw e;
                    }
                });
        },
        SetWindowForeground: async(state, [focus])=>{
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            if (focus !== 0 && (focus | 0) !== OATRUE)
            {
                return E_INVALIDARG;
            }
            const controls = native(d)?.controls;
            if (!d.hwnd || !controls?.place)
            {
                return d.loaded ? withoutWindow('IVideoWindow::SetWindowForeground') : E_NOTIMPL;
            }
            return result(await controls.place(d.hwnd, 0, 0, 0, 0, 0, focus ? 3 : 19,
                host?.currentThread()));
        },
        NotifyOwnerMessage: async(state, args)=>{
            const [owner, message] = args;
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            const windows = native(d);
            if (!d.hwnd || !windows?.user)
            {
                return d.loaded ? withoutWindow('IVideoWindow::NotifyOwnerMessage') : E_NOTIMPL;
            }
            if (message === WM_MOVE || message === WM_SYSCOLORCHANGE || message === WM_ACTIVATEAPP
                || message === WM_DISPLAYCHANGE
                || (message >= WM_QUERYNEWPALETTE && message <= WM_PALETTECHANGED))
            {
                // The two calls differ only in which window the message goes to.
                args[0] = d.hwnd;
                try
                {
                    await windows.user('SendMessageW', args);
                }
                finally
                {
                    args[0] = owner;
                }
            }
            return S_OK;
        },
        HideCursor: (state, [hide])=>{
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            if (!d.loaded && !native(d)?.user)
            {
                return E_NOTIMPL;
            }
            if (d.loaded && hide)
            {
                withoutWindow('IVideoWindow::HideCursor');
            }
            d.window.hiddenCursor = hide ? OATRUE : 0;
            return S_OK;
        },
        IsCursorHidden: (state, [out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            guest.set32(out, d.window.hiddenCursor || 0);
            return S_OK;
        },
    };
    /**
     * @param {import('./filter.js').Windows} windows @param {number} hwnd
     * @param {number} style @param {string} name @param {number} value
     */
    const change = async(windows, hwnd, style, name, value)=>{
        if (!windows.user)
        {
            return E_NOTIMPL;
        }
        if (name === 'Owner')
        {
            parentArgs[0] = hwnd;
            parentArgs[1] = value;
            if (!await windows.user('SetParent', parentArgs))
            {
                return E_INVALIDARG;
            }
            value = value ? style | WS_CHILD : style & ~WS_CHILD;
        }
        styleArgs[0] = hwnd;
        styleArgs[1] = name === 'WindowStyleEx' ? GWL_EXSTYLE : GWL_STYLE;
        styleArgs[2] = value;
        await windows.user('SetWindowLongW', styleArgs);
        return windows.controls.live?.(hwnd) ? S_OK : E_FAIL;
    };
    for (const name of properties)
    {
        const handle = name === 'Owner' || name === 'MessageDrain';
        methods['get_' + name] = (state, [out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            if (d.hwnd && name === 'FullScreenMode')
            {
                return E_NOTIMPL;
            }
            const value = read(d)[name];
            if (handle)
            {
                guest.setIptr(out, value);
            }
            else
            {
                guest.set32(out, value);
            }
            return S_OK;
        };
        methods['put_' + name] = (state, [raw])=>{
            const d = of(state);
            if (disconnected(d))
            {
                return VFW_E_NOT_CONNECTED;
            }
            const value = handle ? raw : raw | 0;
            const w = read(d);
            if (name === 'Left' || name === 'Top' || name === 'Width' || name === 'Height')
            {
                return place(d, name === 'Left' ? value : w.Left, name === 'Top' ? value : w.Top,
                    name === 'Width' ? value : w.Width, name === 'Height' ? value : w.Height);
            }
            if (name === 'Visible' || name === 'WindowState')
            {
                const command = name === 'Visible' ? value ? SW_SHOWNORMAL : SW_HIDE : value;
                w.WindowState = command;
                w.Visible = command === SW_HIDE ? 0 : OATRUE;
                const changed = native(d)?.controls.show?.(d.hwnd ?? 0, command);
                return changed instanceof Promise ? changed.then(shown) : S_OK;
            }
            if (name === 'WindowStyle' && value & (WS_DISABLED | WS_HSCROLL | WS_VSCROLL
                | WS_MINIMIZE | WS_MAXIMIZE))
            {
                return E_INVALIDARG;
            }
            if (d.hwnd && (name === 'WindowStyle' || name === 'WindowStyleEx' || name === 'Owner'))
            {
                const windows = native(d);
                if (!windows)
                {
                    return E_NOTIMPL;
                }
                // A style change cannot show or hide a running video.
                const style = name === 'WindowStyle'
                    ? (value & ~WS_VISIBLE) | (w.Visible ? WS_VISIBLE : 0) : value;
                return change(windows, d.hwnd, w.WindowStyle, name, style);
            }
            if ((name === 'BackgroundPalette' || name === 'BorderColor') && value)
            {
                if (!d.loaded)
                {
                    return E_NOTIMPL;
                }
                withoutWindow(name === 'BackgroundPalette' ? 'IVideoWindow::put_BackgroundPalette'
                    : 'IVideoWindow::put_BorderColor');
            }
            if (name === 'FullScreenMode' && d.hwnd)
            {
                return E_NOTIMPL;
            }
            w[name] = value;
            return S_OK;
        };
    }
    return describe(IID_IVIDEO_WINDOW, IVIDEO_WINDOW_SLOTS, methods);
}

// ShowWindow returns the previous visibility, including zero on the first show.
const shown = ()=>S_OK;
