/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { BITMAPINFOHEADER_LAYOUT } from '../gdi32/structs.js';
import { afterWait, asCaller } from '../after-wait.js';

/**
 * What BeginBufferedPaint hands CreateDIBSection: its header, a mono table's
 * black and white, and the slot the bits' address is put in.
 */
const DIB_REQUEST = struct([['header', BITMAPINFOHEADER_LAYOUT], ['colors', 'u32', 2],
    ['bits', 'ptr']]);

/**
 * uxtheme - the visual-styles engine, on a desktop drawn in the classic style.
 *
 * A program asks whether themes are on before it picks how to draw a control,
 * and a framework binds the whole library by name before it asks anything, so
 * every documented entry point the machine's Windows has is here and none
 * that came later: GetProcAddress answering NULL for one of 7's is how the
 * caller learns it is on XP, and a 7 answers them (a Delphi program
 * binds BufferedPaintInit at its start once the version says 6, and its start
 * fails without it). With no visual style active every question has the classic answer.
 * No theme data opens, so every call about a theme handle is given one this
 * library never made and refuses it as E_HANDLE; the system-metric calls,
 * which are documented to answer the global value when given no theme, ask
 * user32 for it, so a program reading the system through either library is
 * told the same thing.
 */

const S_OK = 0;
/** E_HANDLE: the theme handle is not one OpenThemeData answered. */
const E_HANDLE = 0x80070006;
/** E_POINTER: a pointer the call cannot do without was NULL. */
const E_POINTER = 0x80004003;
/** E_INVALIDARG: the identifier names no value of the kind asked for. */
const E_INVALIDARG = 0x80070057;
/** E_OUTOFMEMORY: no scratch memory for the system's answer. */
const E_OUTOFMEMORY = 0x8007000e;
/** E_FAIL: user32 did not answer the system value asked for. */
const E_FAIL = 0x80004005;
/** E_PROP_ID_UNSUPPORTED: what a question about the current theme meets with none loaded. */
const E_PROP_ID_UNSUPPORTED = 0x80070490;
/** HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND): no visual-style file is there to be read. */
const E_FILE_NOT_FOUND = 0x80070002;

/** SetThemeAppProperties' flags: what a process lets visual styles touch. */
const STAP_ALLOW_NONCLIENT = 0x1;
const STAP_ALLOW_CONTROLS = 0x2;
const STAP_ALLOW_WEBCONTENT = 0x4;

/** GetThemeSysFont's identifiers, and GetThemeSysBool's one. */
const TMT_CAPTIONFONT = 801;
const TMT_SMALLCAPTIONFONT = 802;
const TMT_MENUFONT = 803;
const TMT_STATUSFONT = 804;
const TMT_MSGBOXFONT = 805;
const TMT_ICONTITLEFONT = 806;
const TMT_FLATMENUS = 1001;

const SPI_GETICONTITLELOGFONT = 0x001f;
const SPI_GETNONCLIENTMETRICS = 0x0029;
const SPI_GETFLATMENU = 0x1022;

/** BP_BUFFERFORMAT: a compatible bitmap, a bottom-up DIB, a top-down one, a top-down 1-bit one. */
const BPBF_COMPATIBLEBITMAP = 0;
const BPBF_TOPDOWNDIB = 2;
const BPBF_TOPDOWNMONODIB = 3;
const SRCCOPY = 0x00cc0020;
/** BP_ANIMATIONSTYLE's none: a change shown at once. */
const BPAS_NONE = 0;

/** LOGFONTW, and NONCLIENTMETRICSW as XP lays it out: no iPaddedBorderWidth on the end. */
const LOGFONTW_SIZE = 92;
const NONCLIENTMETRICSW_SIZE = 500;

/**
 * Where each system font sits in NONCLIENTMETRICSW: the caption font after
 * cbSize and the five frame sizes, the small caption and menu fonts each after
 * a pair of sizes of their own, and the status and message fonts straight
 * after the menu's. The icon title font is not among them and has a query of
 * its own.
 */
const NONCLIENT_FONTS = new Map([
    [TMT_CAPTIONFONT, 24],
    [TMT_SMALLCAPTIONFONT, 24 + LOGFONTW_SIZE + 8],
    [TMT_MENUFONT, 24 + 2 * (LOGFONTW_SIZE + 8)],
    [TMT_STATUSFONT, 24 + 2 * (LOGFONTW_SIZE + 8) + LOGFONTW_SIZE],
    [TMT_MSGBOXFONT, 24 + 2 * (LOGFONTW_SIZE + 8) + 2 * LOGFONTW_SIZE],
]);

const WM_ERASEBKGND = 0x0014;
const WM_THEMECHANGED = 0x031a;
const WM_PRINTCLIENT = 0x0318;
const PRF_CLIENT = 0x4;
const GA_PARENT = 1;

/**
 * @typedef {{ handler: (args: number[]) => any }} Export
 *
 * @typedef {Object} ThemeHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {(code: number) => void} [setLastError]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]
 *           Guest memory for a structure user32 fills, freed with `release`.
 * @property {(address: number) => void} [release]
 * @property {(name: string) => Export | undefined} [user32]
 *           user32's export of that name, looked up when called.
 * @property {(name: string) => Export | undefined} [gdi32]
 * @property {{ major: number }} [windows]  The Windows the machine is: 7's
 *           entry points are there from major version 6, XP's alone when absent.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** BP_PAINTPARAMS: its size, its flags, the rectangle left out and the blend. */
const BP_PAINTPARAMS = struct([['cbSize', 'u32'], ['dwFlags', 'u32'], ['prcExclude', 'ptr'],
    ['pBlendFunction', 'ptr']]);
/** BP_ANIMATIONPARAMS: its size, its flags, the style and how long it lasts. */
const BP_ANIMATIONPARAMS = struct([['cbSize', 'u32'], ['dwFlags', 'u32'], ['style', 'u32'],
    ['dwDuration', 'u32']]);

/**
 * A RECT's left, top, right and bottom.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 */
const rectAt = (guest, at)=>[guest.i32(at), guest.i32(at + 4), guest.i32(at + 8),
    guest.i32(at + 12)];

/**
 * @param {ThemeHost} host
 */
export function createThemeFunctions(host){
    const after = afterWait(host);
    const { guest } = host;
    /**
     * What a process has said visual styles may touch. The answer is kept
     * even with none active, since it is the process's own setting and
     * outlives whichever style the user picks.
     */
    let appProperties = STAP_ALLOW_NONCLIENT | STAP_ALLOW_CONTROLS | STAP_ALLOW_WEBCONTENT;

    /** @param {string} name @param {number[]} args @returns {any} */
    const user32 = (name, args)=>host.user32?.(name)?.handler(args) ?? 0;
    /** @param {string} name @param {number[]} args @returns {any} */
    const gdi32 = (name, args)=>host.gdi32?.(name)?.handler(args) ?? 0;

    /** Every call about a theme handle: whatever it was given, this library never made it. */
    const noTheme = ()=>E_HANDLE;

    /**
     * The calls that answer a value rather than an HRESULT say why there is
     * none the only way they can: in the last error.
     */
    const noThemeValue = ()=>{
        host.setLastError?.(E_HANDLE);
        return 0;
    };

    /**
     * Whether a handle names a window. Without user32 to ask, any handle but
     * NULL is taken for one.
     *
     * @param {number} hwnd
     */
    const isWindow = hwnd=>(hwnd >>> 0) !== 0
        && (host.user32?.('IsWindow') === undefined || user32('IsWindow', [hwnd >>> 0]) !== 0);

    /**
     * Runs `use` over guest memory user32 can write into, freed after;
     * null when there is no memory to be had.
     *
     * @template T
     * @param {number} bytes @param {(at: number) => T} use @returns {T | null}
     */
    const withScratch = (bytes, use)=>{
        const at = host.allocate?.(bytes) ?? 0;
        if (at === 0)
        {
            return null;
        }
        try
        {
            return use(at);
        }
        finally
        {
            host.release?.(at);
        }
    };


    /**
     * GetThemeSysFont with no theme: the font the system draws that part of
     * the screen in, as SystemParametersInfo reports it.
     *
     * @param {number} fontId @param {number} out
     */
    const systemFont = (fontId, out)=>{
        if (!out)
        {
            return E_POINTER;
        }
        if ((fontId | 0) === TMT_ICONTITLEFONT)
        {
            return user32('SystemParametersInfoW',
                [SPI_GETICONTITLELOGFONT, LOGFONTW_SIZE, out, 0]) !== 0 ? S_OK : E_FAIL;
        }
        const offset = NONCLIENT_FONTS.get(fontId | 0);
        if (offset === undefined)
        {
            return E_INVALIDARG;
        }
        return withScratch(NONCLIENTMETRICSW_SIZE, at=>{
            guest.set32(at, NONCLIENTMETRICSW_SIZE);
            if (user32('SystemParametersInfoW',
                [SPI_GETNONCLIENTMETRICS, NONCLIENTMETRICSW_SIZE, at, 0]) === 0)
            {
                return E_FAIL;
            }
            guest.copy(out, at + offset, LOGFONTW_SIZE);
            return S_OK;
        }) ?? E_OUTOFMEMORY;
    };

    /**
     * GetThemeSysBool with no theme: the system's own setting, for the one
     * boolean a theme carries. A setting user32 does not answer is off.
     *
     * @param {number} boolId
     */
    const systemBool = boolId=>{
        if ((boolId | 0) !== TMT_FLATMENUS)
        {
            return 0;
        }
        return withScratch(4, at=>(
            user32('SystemParametersInfoW', [SPI_GETFLATMENU, 0, at, 0]) !== 0
                && guest.i32(at) !== 0 ? 1 : 0)) ?? 0;
    };

    /**
     * DrawThemeParentBackground: the parent paints its own client area,
     * erased and then printed, into the child's DC, shifted so the part
     * behind the child lands where the child is and clipped to the area
     * asked for. The child's DC comes back as it went in -- the parent's
     * handlers are free to change it, and the child goes on painting in it.
     * A window that is not a child has no parent behind it to ask.
     *
     * @param {number} hwnd @param {number} hdc @param {number} rect
     */
    const paintParent = (hwnd, hdc, rect)=>{
        if (!isWindow(hwnd))
        {
            return E_HANDLE;
        }
        const parent = user32('GetAncestor', [hwnd >>> 0, GA_PARENT]) >>> 0;
        if (parent === 0 || parent === user32('GetDesktopWindow', []) >>> 0)
        {
            return S_OK;
        }
        const placed = withScratch(16, at=>{
            guest.fill(at, 0, 16);
            user32('MapWindowPoints', [hwnd >>> 0, parent, at, 1]);
            const [x, y] = [guest.i32(at), guest.i32(at + 4)];
            if (!rect)
            {
                user32('GetClientRect', [hwnd >>> 0, at]);
            }
            const [left, top, right, bottom] = rectAt(guest, rect || at);
            return { x, y, area: [left, top, right, bottom] };
        });
        if (placed === null)
        {
            return E_OUTOFMEMORY;
        }
        const saved = gdi32('SaveDC', [hdc >>> 0]);
        gdi32('IntersectClipRect', [hdc >>> 0, ...placed.area]);
        gdi32('OffsetViewportOrgEx', [hdc >>> 0, -placed.x, -placed.y, 0]);
        const restore = ()=>{
            if (saved !== 0)
            {
                gdi32('RestoreDC', [hdc >>> 0, saved]);
            }
        };
        /** @param {number} message @param {number} lParam */
        const send = (message, lParam)=>
            user32('SendMessageW', [parent, message, hdc >>> 0, lParam]);
        /** @type {any} */
        let painted;
        try
        {
            painted = after(send(WM_ERASEBKGND, 0), ()=>send(WM_PRINTCLIENT, PRF_CLIENT));
        }
        catch (e){
            restore();
            throw e;
        }
        if (typeof painted?.then !== 'function')
        {
            restore();
            return S_OK;
        }
        // A parent the program answers for answers later; the DC is put back
        // either way, a fault in its procedure included.
        const as = asCaller(host);
        return Promise.resolve(painted).finally(()=>as(restore)).then(()=>S_OK);
    };

    const xp = {
        IsThemeActive: {
            sig: 'BOOL IsThemeActive(void)',
            handler: ()=>0,
        },

        IsAppThemed: {
            sig: 'BOOL IsAppThemed(void)',
            handler: ()=>0,
        },

        /**
         * No theme data to open, whatever the class: the last error says
         * there is no theme, or that there was no class list to look up.
         */
        OpenThemeData: {
            sig: 'HTHEME OpenThemeData(HWND hwnd, LPCWSTR pszClassList)',
            /** @param {number[]} args */
            handler: ([, classList])=>{
                host.setLastError?.(classList === 0 ? E_POINTER
                    : E_PROP_ID_UNSUPPORTED);
                return 0;
            },
        },

        /** No handle was ever given out. */
        CloseThemeData: {
            sig: 'HRESULT CloseThemeData(HTHEME hTheme)',
            handler: noTheme,
        },

        DrawThemeBackground: {
            sig: 'HRESULT DrawThemeBackground(HTHEME, HDC, int iPartId, int iStateId, '
                + 'LPCRECT pRect, LPCRECT pClipRect)',
            handler: noTheme,
        },

        DrawThemeEdge: {
            sig: 'HRESULT DrawThemeEdge(HTHEME, HDC, int iPartId, int iStateId, '
                + 'LPCRECT pDestRect, UINT uEdge, UINT uFlags, LPRECT pContentRect)',
            handler: noTheme,
        },

        DrawThemeIcon: {
            sig: 'HRESULT DrawThemeIcon(HTHEME, HDC, int iPartId, int iStateId, LPCRECT pRect, '
                + 'HIMAGELIST himl, int iImageIndex)',
            handler: noTheme,
        },

        DrawThemeText: {
            sig: 'HRESULT DrawThemeText(HTHEME, HDC, int iPartId, int iStateId, LPCWSTR pszText, '
                + 'int iCharCount, DWORD dwTextFlags, DWORD dwTextFlags2, LPCRECT pRect)',
            handler: noTheme,
        },

        GetThemeBackgroundContentRect: {
            sig: 'HRESULT GetThemeBackgroundContentRect(HTHEME, HDC, int iPartId, int iStateId, '
                + 'LPCRECT pBoundingRect, LPRECT pContentRect)',
            handler: noTheme,
        },

        GetThemeBackgroundExtent: {
            sig: 'HRESULT GetThemeBackgroundExtent(HTHEME, HDC, int iPartId, int iStateId, '
                + 'LPCRECT pContentRect, LPRECT pExtentRect)',
            handler: noTheme,
        },

        GetThemeBackgroundRegion: {
            sig: 'HRESULT GetThemeBackgroundRegion(HTHEME, HDC, int iPartId, int iStateId, '
                + 'LPCRECT pRect, HRGN *pRegion)',
            handler: noTheme,
        },

        GetThemeBool: {
            sig: 'HRESULT GetThemeBool(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'BOOL *pfVal)',
            handler: noTheme,
        },

        GetThemeColor: {
            sig: 'HRESULT GetThemeColor(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'COLORREF *pColor)',
            handler: noTheme,
        },

        GetThemeEnumValue: {
            sig: 'HRESULT GetThemeEnumValue(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'int *piVal)',
            handler: noTheme,
        },

        GetThemeFilename: {
            sig: 'HRESULT GetThemeFilename(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'LPWSTR pszThemeFilename, int cchMaxBuffChars)',
            handler: noTheme,
        },

        GetThemeFont: {
            sig: 'HRESULT GetThemeFont(HTHEME, HDC, int iPartId, int iStateId, int iPropId, '
                + 'LOGFONTW *pFont)',
            handler: noTheme,
        },

        GetThemeInt: {
            sig: 'HRESULT GetThemeInt(HTHEME, int iPartId, int iStateId, int iPropId, int *piVal)',
            handler: noTheme,
        },

        GetThemeIntList: {
            sig: 'HRESULT GetThemeIntList(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'INTLIST *pIntList)',
            handler: noTheme,
        },

        GetThemeMargins: {
            sig: 'HRESULT GetThemeMargins(HTHEME, HDC, int iPartId, int iStateId, int iPropId, '
                + 'LPCRECT prc, MARGINS *pMargins)',
            handler: noTheme,
        },

        GetThemeMetric: {
            sig: 'HRESULT GetThemeMetric(HTHEME, HDC, int iPartId, int iStateId, int iPropId, '
                + 'int *piVal)',
            handler: noTheme,
        },

        GetThemePartSize: {
            sig: 'HRESULT GetThemePartSize(HTHEME, HDC, int iPartId, int iStateId, LPCRECT prc, '
                + 'THEMESIZE eSize, SIZE *psz)',
            handler: noTheme,
        },

        GetThemePosition: {
            sig: 'HRESULT GetThemePosition(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'POINT *pPoint)',
            handler: noTheme,
        },

        GetThemePropertyOrigin: {
            sig: 'HRESULT GetThemePropertyOrigin(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'PROPERTYORIGIN *pOrigin)',
            handler: noTheme,
        },

        GetThemeRect: {
            sig: 'HRESULT GetThemeRect(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'LPRECT pRect)',
            handler: noTheme,
        },

        GetThemeString: {
            sig: 'HRESULT GetThemeString(HTHEME, int iPartId, int iStateId, int iPropId, '
                + 'LPWSTR pszBuff, int cchMaxBuffChars)',
            handler: noTheme,
        },

        GetThemeTextExtent: {
            sig: 'HRESULT GetThemeTextExtent(HTHEME, HDC, int iPartId, int iStateId, '
                + 'LPCWSTR pszText, int iCharCount, DWORD dwTextFlags, LPCRECT pBoundingRect, '
                + 'LPRECT pExtentRect)',
            handler: noTheme,
        },

        GetThemeTextMetrics: {
            sig: 'HRESULT GetThemeTextMetrics(HTHEME, HDC, int iPartId, int iStateId, '
                + 'TEXTMETRICW *ptm)',
            handler: noTheme,
        },

        /** The point comes by value, two words of the stack. */
        HitTestThemeBackground: {
            sig: 'HRESULT HitTestThemeBackground(HTHEME, HDC, int iPartId, int iStateId, '
                + 'DWORD dwOptions, LPCRECT pRect, HRGN hrgn, POINT ptTest, WORD *pwHitTestCode)',
            handler: noTheme,
        },

        IsThemeBackgroundPartiallyTransparent: {
            sig: 'BOOL IsThemeBackgroundPartiallyTransparent(HTHEME, int iPartId, int iStateId)',
            handler: noThemeValue,
        },

        IsThemePartDefined: {
            sig: 'BOOL IsThemePartDefined(HTHEME, int iPartId, int iStateId)',
            handler: noThemeValue,
        },

        /** With no theme, the global system colour. */
        GetThemeSysColor: {
            sig: 'COLORREF GetThemeSysColor(HTHEME hTheme, int iColorId)',
            /** @param {number[]} args */
            handler: ([theme, colorId])=>((theme >>> 0) === 0
                ? user32('GetSysColor', [colorId]) : noThemeValue()),
        },

        /**
         * With no theme, the system's own brush for the colour, which the
         * caller must not delete.
         */
        GetThemeSysColorBrush: {
            sig: 'HBRUSH GetThemeSysColorBrush(HTHEME hTheme, int iColorId)',
            /** @param {number[]} args */
            handler: ([theme, colorId])=>((theme >>> 0) === 0
                ? user32('GetSysColorBrush', [colorId]) : noThemeValue()),
        },

        /** With no theme, the identifier is GetSystemMetrics' own index. */
        GetThemeSysSize: {
            sig: 'int GetThemeSysSize(HTHEME hTheme, int iSizeId)',
            /** @param {number[]} args */
            handler: ([theme, sizeId])=>((theme >>> 0) === 0
                ? user32('GetSystemMetrics', [sizeId]) : noThemeValue()),
        },

        GetThemeSysBool: {
            sig: 'BOOL GetThemeSysBool(HTHEME hTheme, int iBoolId)',
            /** @param {number[]} args */
            handler: ([theme, boolId])=>((theme >>> 0) === 0
                ? systemBool(boolId) : noThemeValue()),
        },

        GetThemeSysFont: {
            sig: 'HRESULT GetThemeSysFont(HTHEME hTheme, int iFontId, LOGFONTW *plf)',
            /** @param {number[]} args */
            handler: ([theme, fontId, out])=>((theme >>> 0) === 0
                ? systemFont(fontId, out) : E_HANDLE),
        },

        /**
         * A theme's own value -- its minimum colour depth -- that the system
         * has no counterpart of: the handle is required.
         */
        GetThemeSysInt: {
            sig: 'HRESULT GetThemeSysInt(HTHEME hTheme, int iIntId, int *piValue)',
            handler: noTheme,
        },

        /** The theme's style sheet names: the handle is required. */
        GetThemeSysString: {
            sig: 'HRESULT GetThemeSysString(HTHEME hTheme, int iStringId, LPWSTR pszStringBuff, '
                + 'int cchMaxStringChars)',
            handler: noTheme,
        },

        /** There is no current theme to name; the buffers are left as they were. */
        GetCurrentThemeName: {
            sig: 'HRESULT GetCurrentThemeName(LPWSTR pszThemeFileName, int cchMaxNameChars, '
                + 'LPWSTR pszColorBuff, int cchMaxColorChars, LPWSTR pszSizeBuff, '
                + 'int cchMaxSizeChars)',
            handler: ()=>E_PROP_ID_UNSUPPORTED,
        },

        /**
         * Asked of a style file rather than the current theme, and none is
         * installed for it to be read from.
         */
        GetThemeDocumentationProperty: {
            sig: 'HRESULT GetThemeDocumentationProperty(LPCWSTR pszThemeName, '
                + 'LPCWSTR pszPropertyName, LPWSTR pszValueBuff, int cchMaxValChars)',
            handler: ()=>E_FILE_NOT_FOUND,
        },

        /** About a window rather than a theme, so it works with none active. */
        DrawThemeParentBackground: {
            sig: 'HRESULT DrawThemeParentBackground(HWND hwnd, HDC hdc, const RECT *prc)',
            /** @param {number[]} args */
            handler: ([hwnd, hdc, rect])=>paintParent(hwnd, hdc, rect),
        },

        /**
         * No window has theme data. A handle that is not a window is the
         * one case the last error is set for.
         */
        GetWindowTheme: {
            sig: 'HTHEME GetWindowTheme(HWND hwnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                if (!isWindow(hwnd))
                {
                    host.setLastError?.(E_HANDLE);
                }
                return 0;
            },
        },

        /**
         * The window is sent WM_THEMECHANGED, itself and not its children,
         * so that it looks its theme up again -- and finds none, as before.
         */
        SetWindowTheme: {
            sig: 'HRESULT SetWindowTheme(HWND hwnd, LPCWSTR pszSubAppName, LPCWSTR pszSubIdList)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                if (!isWindow(hwnd))
                {
                    return E_HANDLE;
                }
                return after(user32('SendMessageW', [hwnd >>> 0, WM_THEMECHANGED, 0, 0]),
                    ()=>S_OK);
            },
        },

        /**
         * A dialog background drawn from a theme, of which there is none:
         * the dialog keeps the colour the classic style erases it with.
         */
        EnableThemeDialogTexture: {
            sig: 'HRESULT EnableThemeDialogTexture(HWND hwnd, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(isWindow(hwnd) ? S_OK : E_HANDLE),
        },

        /** There is no texture to draw. */
        IsThemeDialogTextureEnabled: {
            sig: 'BOOL IsThemeDialogTextureEnabled(HWND hwnd)',
            handler: ()=>0,
        },

        /**
         * Turning theming off leaves it off; turning it on brings back the
         * theme the user last had active, and this user had none.
         */
        EnableTheming: {
            sig: 'HRESULT EnableTheming(BOOL fEnable)',
            handler: ()=>S_OK,
        },

        GetThemeAppProperties: {
            sig: 'DWORD GetThemeAppProperties(void)',
            handler: ()=>appProperties,
        },

        SetThemeAppProperties: {
            sig: 'void SetThemeAppProperties(DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([flags])=>{
                appProperties = flags >>> 0;
                return 0;
            },
        },
    };
    const major = host.windows?.major ?? 5;
    return {
        ...xp,
        ...major >= 6 ? win7Functions(host, gdi32, isWindow) : {},
        ...major >= 10 ? {
            /**
             * HTHEME OpenThemeDataForDpi(HWND, LPCWSTR pszClassList, UINT dpi), Windows 10
             * 1703's: no style, no theme, as OpenThemeData.
             */
            OpenThemeDataForDpi: {
                sig: 'HTHEME OpenThemeDataForDpi(HWND, LPCWSTR pszClassList, UINT dpi)',
                /** @param {number[]} args */
                handler: ([hwnd, classList])=>xp.OpenThemeData.handler([hwnd, classList]),
            },
        } : {},
    };
}

/**
 * What Windows 7 has beyond XP. Buffered painting needs no theme: a paint goes to a DIB
 * section the size of the target's rectangle and is copied over at the end.
 * The questions about a theme handle have no theme to answer from, as on XP,
 * and composition is on, as DwmIsCompositionEnabled says.
 *
 * @param {ThemeHost} host
 * @param {(name: string, args: number[]) => any} gdi32
 * @param {(hwnd: number) => boolean} isWindow
 * @returns {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>}
 */
function win7Functions(host, gdi32, isWindow){
    const after = afterWait(host);
    /**
     * @typedef {{ target: number, rect: number[], dc: number, bitmap: number, previous: number,
     *     bits: number, format: number, blend: number }} PaintBuffer
     */
    /** @type {Map<number, PaintBuffer>} */
    const buffers = new Map();
    let nextBuffer = 0x5000;
    const { guest } = host;
    const PARAMS = BP_PAINTPARAMS.at(guest.pointerSize);
    /** @param {number} handle */
    const bufferOf = handle=>buffers.get(handle >>> 0);

    /**
     * Changes each pixel of a 32-bit buffer within a rectangle of the target's
     * coordinates, the whole buffer for NULL. A null alpha clears all channels.
     *
     * @param {PaintBuffer} buffer @param {number} rect @param {number | null} alpha
     */
    const eachPixel = (buffer, rect, alpha)=>{
        if (buffer.format === BPBF_TOPDOWNMONODIB)
        {
            return E_FAIL;
        }
        const [left, top, right, bottom] = buffer.rect;
        const [x0, y0, x1, y1] = rect ? rectAt(guest, rect) : buffer.rect;
        const from = Math.max(x0, left) - left;
        const count = Math.min(x1, right) - left - from;
        const first = Math.max(y0, top) - top;
        const last = Math.min(y1, bottom) - top;
        if (count <= 0 || first >= last)
        {
            return S_OK;
        }
        /** @param {Uint8Array} part @param {number} offset */
        const setAlpha = (part, offset)=>{
            for (let i = 3 - (offset & 3); i < part.length; i += 4)
            {
                part[i] = /** @type {number} */ (alpha);
            }
        };
        for (let y = first; y < last; y++)
        {
            // Only a top-down buffer keeps its top row first.
            const row = buffer.format === BPBF_TOPDOWNDIB ? y : bottom - top - 1 - y;
            const at = buffer.bits + (row * (right - left) + from) * 4;
            if (alpha === null)
            {
                guest.fill(at, 0, count * 4);
                continue;
            }
            guest.writeInto(at, count * 4, setAlpha, true);
        }
        return S_OK;
    };

    const paint = {
        /** A thread's buffers need no setting up. */
        BufferedPaintInit: { sig: 'HRESULT BufferedPaintInit(void)', handler: ()=>S_OK },

        BufferedPaintUnInit: { sig: 'HRESULT BufferedPaintUnInit(void)', handler: ()=>S_OK },

        /**
         * A memory DC over a DIB section of the rectangle's size, its origin
         * moved so the program draws in the target's coordinates. A new
         * section is zeros, which BPPF_ERASE asks for and the rest may start
         * from. A compatible bitmap is a 32-bit one, as the display's is.
         */
        BeginBufferedPaint: {
            sig: 'HPAINTBUFFER BeginBufferedPaint(HDC hdcTarget, const RECT *prcTarget, '
                + 'BP_BUFFERFORMAT dwFormat, BP_PAINTPARAMS *pPaintParams, HDC *phdc)',
            /** @param {number[]} args */
            handler: ([target, rect, format, params, dcOut])=>{
                if ((target >>> 0) === 0 || !rect
                    || (format >>> 0) > BPBF_TOPDOWNMONODIB)
                {
                    return 0;
                }
                const box = rectAt(guest, rect);
                const [left, top, right, bottom] = box;
                if (right <= left || bottom <= top)
                {
                    return 0;
                }
                const exclude = params ? guest.ptr(params + PARAMS.prcExclude) : 0;
                const blend = params ? guest.ptr(params + PARAMS.pBlendFunction) : 0;
                if (exclude !== 0)
                {
                    host.divergence?.('BeginBufferedPaint',
                        'prcExclude is copied to the target with the rest');
                }
                const mono = (format >>> 0) === BPBF_TOPDOWNMONODIB;
                const request = DIB_REQUEST.at(guest.pointerSize);
                const info = host.allocate?.(request.SIZE) ?? 0;
                if (info === 0)
                {
                    return 0;
                }
                try
                {
                    // BITMAPINFOHEADER, a mono table's black and white, and
                    // where CreateDIBSection puts the bits' address.
                    guest.set32s(info, [40, right - left,
                        (format >>> 0) === BPBF_TOPDOWNDIB || mono ? top - bottom : bottom - top,
                        (mono ? 1 : 32) << 16 | 1, 0, 0, 0, 0, 0, 0, 0, 0xffffff, 0]);
                    const dc = gdi32('CreateCompatibleDC', [target >>> 0]) >>> 0;
                    const bitmap = dc === 0 ? 0
                        : gdi32('CreateDIBSection', [dc, info, 0, info + request.bits, 0]) >>> 0;
                    if (bitmap === 0)
                    {
                        if (dc !== 0)
                        {
                            gdi32('DeleteDC', [dc]);
                        }
                        return 0;
                    }
                    const previous = gdi32('SelectObject', [dc, bitmap]) >>> 0;
                    gdi32('SetViewportOrgEx', [dc, -left | 0, -top | 0, 0]);
                    const handle = nextBuffer++;
                    buffers.set(handle, { target: target >>> 0, rect: box, dc, bitmap, previous,
                        bits: guest.ptr(info + request.bits), format: format >>> 0, blend });
                    if (dcOut !== 0)
                    {
                        guest.setPtr(dcOut, dc);
                    }
                    return handle;
                }
                finally
                {
                    host.release?.(info);
                }
            },
        },

        /**
         * The buffer copied to its rectangle of the target, blended where the
         * paint's parameters gave a BLENDFUNCTION, and freed.
         */
        EndBufferedPaint: {
            sig: 'HRESULT EndBufferedPaint(HPAINTBUFFER hBufferedPaint, BOOL fUpdateTarget)',
            /** @param {number[]} args */
            handler: ([handle, update])=>{
                const buffer = bufferOf(handle);
                if (!buffer)
                {
                    return E_INVALIDARG;
                }
                buffers.delete(handle >>> 0);
                const [left, top, right, bottom] = buffer.rect;
                const [width, height] = [right - left, bottom - top];
                const free = ()=>{
                    gdi32('SelectObject', [buffer.dc, buffer.previous]);
                    gdi32('DeleteObject', [buffer.bitmap]);
                    gdi32('DeleteDC', [buffer.dc]);
                    return S_OK;
                };
                if ((update >>> 0) === 0)
                {
                    return free();
                }
                return after(buffer.blend === 0
                    ? gdi32('BitBlt', [buffer.target, left, top, width, height,
                        buffer.dc, left, top, SRCCOPY])
                    : gdi32('GdiAlphaBlend', [buffer.target, left, top, width, height,
                        buffer.dc, left, top, width, height, guest.u32(buffer.blend)]),
                free);
            },
        },

        GetBufferedPaintDC: {
            sig: 'HDC GetBufferedPaintDC(HPAINTBUFFER hBufferedPaint)',
            /** @param {number[]} args */
            handler: ([handle])=>bufferOf(handle)?.dc ?? 0,
        },

        GetBufferedPaintTargetDC: {
            sig: 'HDC GetBufferedPaintTargetDC(HPAINTBUFFER hBufferedPaint)',
            /** @param {number[]} args */
            handler: ([handle])=>bufferOf(handle)?.target ?? 0,
        },

        GetBufferedPaintTargetRect: {
            sig: 'HRESULT GetBufferedPaintTargetRect(HPAINTBUFFER hBufferedPaint, RECT *prc)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const buffer = bufferOf(handle);
                if (!buffer || !out)
                {
                    return E_INVALIDARG;
                }
                guest.set32s(out, buffer.rect);
                return S_OK;
            },
        },

        /**
         * A DIB buffer's pixels and its row in pixels; a compatible bitmap has
         * none a program may address.
         */
        GetBufferedPaintBits: {
            sig: 'HRESULT GetBufferedPaintBits(HPAINTBUFFER hBufferedPaint, RGBQUAD **ppbBuffer, '
                + 'int *pcxRow)',
            /** @param {number[]} args */
            handler: ([handle, bitsOut, rowOut])=>{
                const buffer = bufferOf(handle);
                if (!buffer || !bitsOut || !rowOut)
                {
                    return E_INVALIDARG;
                }
                if (buffer.format === BPBF_COMPATIBLEBITMAP)
                {
                    return E_FAIL;
                }
                guest.setPtr(bitsOut, buffer.bits);
                guest.set32(rowOut, buffer.rect[2] - buffer.rect[0]);
                return S_OK;
            },
        },

        /** ARGB 0. */
        BufferedPaintClear: {
            sig: 'HRESULT BufferedPaintClear(HPAINTBUFFER hBufferedPaint, const RECT *prc)',
            /** @param {number[]} args */
            handler: ([handle, rect])=>{
                const buffer = bufferOf(handle);
                return buffer ? eachPixel(buffer, rect, null) : E_INVALIDARG;
            },
        },

        BufferedPaintSetAlpha: {
            sig: 'HRESULT BufferedPaintSetAlpha(HPAINTBUFFER hBufferedPaint, const RECT *prc, '
                + 'BYTE alpha)',
            /** @param {number[]} args */
            handler: ([handle, rect, alpha])=>{
                const buffer = bufferOf(handle);
                return buffer ? eachPixel(buffer, rect, alpha) : E_INVALIDARG;
            },
        },

        /**
         * No transition is played: *phdcFrom is NULL, which tells the caller to
         * paint only the final state, into *phdcTo, a buffered paint of the
         * target that EndBufferedAnimation puts there -- what Windows does for
         * an animation of no duration. One asked to last is shown at its end
         * at once, said once.
         */
        BeginBufferedAnimation: {
            sig: 'HANIMATIONBUFFER BeginBufferedAnimation(HWND hwnd, HDC hdcTarget, '
                + 'const RECT *prcTarget, BP_BUFFERFORMAT dwFormat, '
                + 'BP_PAINTPARAMS *pPaintParams, BP_ANIMATIONPARAMS *pAnimationParams, '
                + 'HDC *phdcFrom, HDC *phdcTo)',
            /** @param {number[]} args */
            handler: ([hwnd, target, rect, format, params, animation, fromOut, toOut])=>{
                if (!isWindow(hwnd) || !toOut)
                {
                    return 0;
                }
                const A = BP_ANIMATIONPARAMS.at(guest.pointerSize);
                const style = animation ? guest.u32(animation + A.style) : 0;
                const duration = animation ? guest.u32(animation + A.dwDuration) : 0;
                if (style !== BPAS_NONE && duration !== 0)
                {
                    host.divergence?.('BeginBufferedAnimation',
                        'a transition is shown at its final state at once, not played');
                }
                const handle = paint.BeginBufferedPaint.handler([target, rect, format, params,
                    toOut]);
                if (fromOut !== 0)
                {
                    guest.setPtr(fromOut, 0);
                }
                return handle;
            },
        },

        EndBufferedAnimation: {
            sig: 'HRESULT EndBufferedAnimation(HANIMATIONBUFFER hbpAnimation, BOOL fUpdateTarget)',
            /** @param {number[]} args */
            handler: ([handle, update])=>paint.EndBufferedPaint.handler([handle, update]),
        },

        /**
         * FALSE, no
         * transition being under way, so the window paints itself as usual.
         */
        BufferedPaintRenderAnimation: {
            sig: 'BOOL BufferedPaintRenderAnimation(HWND hwnd, '
                + 'HDC hdcTarget)',
            handler: ()=>0,
        },

        /** None runs to stop. */
        BufferedPaintStopAllAnimations: {
            sig: 'HRESULT BufferedPaintStopAllAnimations(HWND hwnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(isWindow(hwnd) ? S_OK : E_HANDLE),
        },

        /** The desktop is composed, as DWM says. */
        IsCompositionActive: { sig: 'BOOL IsCompositionActive(void)', handler: ()=>1 },

        /** No style, no theme, as OpenThemeData. */
        OpenThemeDataEx: {
            sig: 'HTHEME OpenThemeDataEx(HWND, LPCWSTR, DWORD)',
            handler: ()=>{
                host.setLastError?.(E_PROP_ID_UNSUPPORTED);
                return 0;
            },
        },

        /** The questions about a theme handle: this library never made one. */
        DrawThemeTextEx: {
            sig: 'HRESULT DrawThemeTextEx(HTHEME hTheme, HDC hdc, int iPartId, int iStateId, '
                + 'LPCWSTR pszText, int cchText, DWORD dwTextFlags, LPRECT pRect, '
                + 'const DTTOPTS *pOptions)',
            handler: ()=>E_HANDLE,
        },
        GetThemeBitmap: {
            sig: 'HRESULT GetThemeBitmap(HTHEME hTheme, int iPartId, int iStateId, int iPropId, '
                + 'ULONG dwFlags, HBITMAP *phBitmap)',
            handler: ()=>E_HANDLE,
        },
        GetThemeStream: {
            sig: 'HRESULT GetThemeStream(HTHEME hTheme, int iPartId, int iStateId, int iPropId, '
                + 'VOID **ppvStream, DWORD *pcbStream, HINSTANCE hInst)',
            handler: ()=>E_HANDLE,
        },
        GetThemeTransitionDuration: {
            sig: 'HRESULT GetThemeTransitionDuration(HTHEME hTheme, int iPartId, '
                + 'int iStateIdFrom, int iStateIdTo, int iPropId, DWORD *pdwDuration)',
            handler: ()=>E_HANDLE,
        },

        SetWindowThemeAttribute: {
            sig: 'HRESULT SetWindowThemeAttribute(HWND, WINDOWTHEMEATTRIBUTETYPE, PVOID, DWORD)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(isWindow(hwnd) ? S_OK : E_HANDLE),
        },
    };
    return paint;
}
