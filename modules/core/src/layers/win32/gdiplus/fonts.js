/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s fonts: families by name or generic, fonts of a family at a size and
 * style, from a LOGFONT or a DC's font, and their measurements - what
 * System.Drawing reads when WinForms starts (Control.DefaultFont is
 * SystemFonts.DefaultFont, DEFAULT_GUI_FONT through Font.FromHfont, measured
 * in points by Font.SizeInPoints) and when it lays out text.
 *
 * A family is one of gdi32's faces (`faces.js`), its design metrics gdi32's
 * own for the face (`designCell`), so GDI and GDI+ measure a face alike. GDI+
 * takes outline faces only: a bitmap face named in a LOGFONT is
 * NotTrueTypeFont, and by name it is a family not found, as GDI+ answers.
 */

import { FACES, FF_MODERN, FF_ROMAN, designCell, faceNamed, fontFamilies }
    from '../gdi32/faces.js';
import { bitsFloat } from '../../../system/floats.js';

/** GpStatus (gdiplustypes.h). */
const Ok = 0;
const InvalidParameter = 2;
const OutOfMemory = 3;
const FontFamilyNotFound = 14;
const NotTrueTypeFont = 16;

/** GpUnit. A font may be in any but Display, which names no size of its own. */
const UnitWorld = 0;
const UnitDisplay = 1;
const UnitPoint = 3;
const UnitInch = 4;
const UnitDocument = 5;
const UnitMillimeter = 6;

/** FontStyle. */
const FontStyleBold = 1;
const FontStyleItalic = 2;
const FontStyleUnderline = 4;
const FontStyleStrikeout = 8;

/** The display's resolution, as gdi32 answers LOGPIXELSX and LOGPIXELSY. */
const DPI = 96;

/** LOGFONTW: the fields to lfPitchAndFamily, then lfFaceName of LF_FACESIZE characters. */
const LF_FACE = 28;
const LF_FACESIZE = 32;
/** The most of a name read: a path, as GDI+'s host reads one. */
const NAME_BYTES = 0x8000;
/** FW_BOLD's half-way down, where GDI starts drawing a face bold. */
const BOLD_WEIGHT = 600;
const DEFAULT_CHARSET = 1;

/** The faces GDI+'s generic families are (GdipGetGenericFontFamily*). */
const SANS_SERIF = 'Microsoft Sans Serif';
const SERIF = 'Times New Roman';
const MONOSPACE = 'Courier New';

/**
 * Pixels of `size` in `unit` at `dpi`.
 *
 * @param {number} size @param {number} unit @param {number} dpi
 */
const pixelsOf = (size, unit, dpi)=>{
    switch (unit)
    {
        case UnitPoint: return size * dpi / 72;
        case UnitInch: return size * dpi;
        case UnitDocument: return size * dpi / 300;
        case UnitMillimeter: return size * dpi / 25.4;
        default: return size;
    }
};

/**
 * The outline face a name is, substitutes followed; 'bitmap' for a bitmap face,
 * null for none.
 *
 * @param {string} name
 * @returns {string | 'bitmap' | null}
 */
const outlineFace = name=>{
    const named = faceNamed(name);
    const face = named?.substitute ? faceNamed(named.substitute) : named;
    if (!face)
    {
        return null;
    }
    return designCell(face.name) ? face.name : 'bitmap';
};

/**
 * What the fonts need of GDI+'s host: guest memory, and GDI's own exports.
 *
 * @typedef {Object} FontHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  zero when none is left
 * @property {(address: number) => void} free
 * @property {(name: string, args: number[]) => number} [gdi32]
 * @property {(path: string) => Promise<Uint8Array | null> | Uint8Array | null} [readFile]
 */

/**
 * @param {Object} options
 * @param {FontHost} options.host
 * @param {() => number} options.handle  A new GDI+ object's handle.
 * @param {(handle: number) => boolean} options.isGraphics
 */
export function createFontFunctions({ host, handle, isGraphics }){
    const { guest } = host;
    /** @type {Map<number, string>} each family: its face */
    const families = new Map();
    /**
     * Each font collection: the families a private one was given; the
     * installed one, made once, lists the outline faces there are.
     *
     * @type {Map<number, { installed: boolean, names: string[] }>}
     */
    const collections = new Map();
    let installed = 0;
    /** The installed outline faces, by name: each a face of its own, not a substitute. */
    const installedNames = ()=>FACES.filter(f=>!f.substitute && designCell(f.name) !== null)
        .map(f=>f.name).sort((a, b)=>a.localeCompare(b));
    /** @type {Map<number, { face: string, size: number, style: number, unit: number }>} */
    const fonts = new Map();


    /** @param {string} face @param {number} out */
    const newFamily = (face, out)=>{
        const made = handle();
        families.set(made, face);
        guest.setPtr(out, made);
        return Ok;
    };
    /**
     * @param {{ face: string, size: number, style: number, unit: number }} font @param {number} out
     */
    const newFont = (font, out)=>{
        const made = handle();
        fonts.set(made, { ...font });
        guest.setPtr(out, made);
        return Ok;
    };

    /**
     * A font from a LOGFONT's fields: an outline face, its unknown names the
     * face of their family's generic one as GDI's mapper picks; a size in
     * World units of the character height asked, a cell height becoming the
     * em it holds.
     *
     * @param {number} lf @param {boolean} wide @param {number} out
     */
    const fromLogfont = (lf, wide, out)=>{
        const family = guest.u8(lf + 27) & 0xf0;
        const found = outlineFace(guest.text(lf + LF_FACE, wide, LF_FACESIZE * (wide ? 2 : 1)));
        if (found === 'bitmap')
        {
            return NotTrueTypeFont;
        }
        const face = found ?? (family === FF_ROMAN ? SERIF
            : family === FF_MODERN ? MONOSPACE : SANS_SERIF);
        const cell = /** @type {NonNullable<ReturnType<typeof designCell>>} */ (designCell(face));
        const height = guest.i32(lf);
        const size = height < 0 ? -height
            : height > 0 ? height * cell.unitsPerEm / (cell.ascent + cell.descent) : 13;
        const style = (guest.i32(lf + 16) >= BOLD_WEIGHT ? FontStyleBold : 0)
            | (guest.u8(lf + 20) ? FontStyleItalic : 0)
            | (guest.u8(lf + 21) ? FontStyleUnderline : 0)
            | (guest.u8(lf + 22) ? FontStyleStrikeout : 0);
        return newFont({ face, size, style, unit: UnitWorld }, out);
    };

    /**
     * A LOGFONT of a font in the caller's memory, `height` pixels high (a
     * negative height, for the em), its weight and flags from the style, its
     * face's name, `quality` its lfQuality.
     *
     * @param {number} out @param {{ face: string, style: number }} font
     * @param {number} height @param {boolean} wide @param {number} [quality]
     */
    const putLogfont = (out, font, height, wide, quality = 0)=>{
        guest.fill(out, 0, LF_FACE + LF_FACESIZE * (wide ? 2 : 1));
        guest.set32(out, -height);
        guest.set32(out + 16, font.style & FontStyleBold ? 700 : 400);
        guest.set8(out + 20, font.style & FontStyleItalic ? 1 : 0);
        guest.set8(out + 21, font.style & FontStyleUnderline ? 1 : 0);
        guest.set8(out + 22, font.style & FontStyleStrikeout ? 1 : 0);
        guest.set8(out + 23, DEFAULT_CHARSET);
        guest.set8(out + 26, quality);
        guest.setText(out + LF_FACE, font.face, wide, LF_FACESIZE);
    };

    /**
     * A LOGFONT of a font, at the display's resolution.
     *
     * @param {number} font @param {number} out @param {boolean} wide
     */
    const toLogfont = (font, out, wide)=>{
        const held = fonts.get(font >>> 0);
        if (!held || !out)
        {
            return InvalidParameter;
        }
        putLogfont(out, held, Math.round(pixelsOf(held.size, held.unit, DPI)), wide);
        return Ok;
    };

    /**
     * One of a family's design metrics, in font units.
     *
     * @param {'unitsPerEm' | 'ascent' | 'descent' | 'spacing'} which
     */
    const familyMetric = which=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [family, , out])=>{
            const face = families.get(family);
            if (face === undefined || !out)
            {
                return InvalidParameter;
            }
            const cell = /** @type {NonNullable<ReturnType<typeof designCell>>} */ (
                designCell(face));
            guest.set16(out, which === 'spacing' ? cell.ascent + cell.descent : cell[which]);
            return Ok;
        },
    });

    /**
     * A font's line spacing in pixels at `dpi`: its em in pixels over the em
     * its family is designed in, times the cell.
     *
     * @param {{ face: string, size: number, unit: number }} font @param {number} dpi
     */
    const spacingPixels = (font, dpi)=>{
        const cell = /** @type {NonNullable<ReturnType<typeof designCell>>} */ (
            designCell(font.face));
        return pixelsOf(font.size, font.unit, dpi) * (cell.ascent + cell.descent)
            / cell.unitsPerEm;
    };

    /** @param {string} face */
    const generic = face=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [out])=>(!out ? InvalidParameter
            : newFamily(face, out)),
    });

    const functions = {
        /**
         * Status GdipCreateFontFamilyFromName(const WCHAR *name,
         *   GpFontCollection *collection, GpFontFamily **family)
         *
         * An outline face by name, substitutes followed; any other name, a
         * bitmap face's among them, is FontFamilyNotFound.
         */
        GdipCreateFontFamilyFromName: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([name, collection, out])=>{
                if (!name || !out)
                {
                    return InvalidParameter;
                }
                const wanted = guest.wstr(name, NAME_BYTES);
                const own = collections.get(collection);
                const added = own && !own.installed ? own.names.find(n=>n.toLowerCase()
                    === wanted.toLowerCase()) : undefined;
                if (added)
                {
                    return newFamily(added, out);
                }
                const face = outlineFace(wanted);
                return face === null || face === 'bitmap' ? FontFamilyNotFound
                    : newFamily(face, out);
            },
        },

        /** Status GdipGetGenericFontFamilySansSerif(GpFontFamily **family) */
        GdipGetGenericFontFamilySansSerif: generic(SANS_SERIF),
        /** Status GdipGetGenericFontFamilySerif(GpFontFamily **family) */
        GdipGetGenericFontFamilySerif: generic(SERIF),
        /** Status GdipGetGenericFontFamilyMonospace(GpFontFamily **family) */
        GdipGetGenericFontFamilyMonospace: generic(MONOSPACE),

        /** Status GdipCloneFontFamily(GpFontFamily *family, GpFontFamily **clone) */
        GdipCloneFontFamily: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([family, out])=>{
                const face = families.get(family);
                return face === undefined || !out ? InvalidParameter
                    : newFamily(face, out);
            },
        },

        /** Status GdipDeleteFontFamily(GpFontFamily *family) */
        GdipDeleteFontFamily: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([family])=>(families.delete(family) ? Ok : InvalidParameter),
        },

        /**
         * Status GdipGetFamilyName(GpFontFamily *family, WCHAR name[LF_FACESIZE], LANGID language)
         */
        GdipGetFamilyName: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([family, out])=>{
                const face = families.get(family);
                if (face === undefined || !out)
                {
                    return InvalidParameter;
                }
                guest.fill(out, 0, LF_FACESIZE * 2);
                guest.writeWide(out, face, LF_FACESIZE);
                return Ok;
            },
        },

        /**
         * Status GdipIsStyleAvailable(GpFontFamily *family, INT style, BOOL *available)
         *
         * Every style: GDI draws a face bold or italic it has no face of.
         */
        GdipIsStyleAvailable: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([family, , out])=>{
                if (!families.has(family) || !out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, 1);
                return Ok;
            },
        },

        /** Status GdipGetEmHeight(GpFontFamily *family, INT style, UINT16 *em) */
        GdipGetEmHeight: familyMetric('unitsPerEm'),
        /** Status GdipGetCellAscent(GpFontFamily *family, INT style, UINT16 *ascent) */
        GdipGetCellAscent: familyMetric('ascent'),
        /** Status GdipGetCellDescent(GpFontFamily *family, INT style, UINT16 *descent) */
        GdipGetCellDescent: familyMetric('descent'),
        /**
         * Status GdipGetLineSpacing(GpFontFamily *family, INT style, UINT16 *spacing): the cell.
         */
        GdipGetLineSpacing: familyMetric('spacing'),

        /**
         * Status GdipCreateFont(const GpFontFamily *family, REAL size, INT style,
         *   Unit unit, GpFont **font)
         */
        GdipCreateFont: {
            argBytes: 20,
            floats: { 1: 'f32' },
            /** @param {number[]} args */
            handler: ([family, size, style, unit, out])=>{
                const face = families.get(family);
                const em = bitsFloat(size);
                if (face === undefined || !out || !(em > 0)
                    || (unit >>> 0) === UnitDisplay || (unit >>> 0) > UnitMillimeter)
                {
                    return InvalidParameter;
                }
                return newFont({ face, size: em, style: style & 0xf, unit: unit >>> 0 }, out);
            },
        },

        /** Status GdipCreateFontFromLogfontW(HDC hdc, const LOGFONTW *logfont, GpFont **font) */
        GdipCreateFontFromLogfontW: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([hdc, logfont, out])=>{
                if (!hdc || !logfont || !out)
                {
                    return InvalidParameter;
                }
                return fromLogfont(logfont, true, out);
            },
        },

        /** Status GdipCreateFontFromLogfontA(HDC hdc, const LOGFONTA *logfont, GpFont **font) */
        GdipCreateFontFromLogfontA: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([hdc, logfont, out])=>{
                if (!hdc || !logfont || !out)
                {
                    return InvalidParameter;
                }
                return fromLogfont(logfont, false, out);
            },
        },

        /**
         * Status GdipCreateFontFromDC(HDC hdc, GpFont **font): the font the DC
         * has selected, as its LOGFONT describes it.
         */
        GdipCreateFontFromDC: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([hdc, out])=>{
                if (!hdc || !out || !host.gdi32)
                {
                    return InvalidParameter;
                }
                // OBJ_FONT; then GetObjectW of a LOGFONTW's size.
                const font = host.gdi32('GetCurrentObject', [hdc >>> 0, 6]);
                const at = host.allocate(LF_FACE + LF_FACESIZE * 2);
                if (at === 0)
                {
                    return OutOfMemory;
                }
                try
                {
                    if (font === 0 || host.gdi32('GetObjectW', [font, LF_FACE + LF_FACESIZE * 2,
                        at]) === 0)
                    {
                        return InvalidParameter;
                    }
                    return fromLogfont(at, true, out);
                }
                finally
                {
                    host.free(at);
                }
            },
        },

        /** Status GdipCloneFont(GpFont *font, GpFont **clone) */
        GdipCloneFont: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([font, out])=>{
                const held = fonts.get(font);
                return !held || !out ? InvalidParameter : newFont(held, out);
            },
        },

        /** Status GdipDeleteFont(GpFont *font) */
        GdipDeleteFont: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([font])=>(fonts.delete(font) ? Ok : InvalidParameter),
        },

        /** Status GdipGetFamily(GpFont *font, GpFontFamily **family): a family of its own. */
        GdipGetFamily: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([font, out])=>{
                const held = fonts.get(font);
                return !held || !out ? InvalidParameter : newFamily(held.face,
                    out);
            },
        },

        /** Status GdipGetFontSize(GpFont *font, REAL *size): the em, in the font's unit. */
        GdipGetFontSize: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([font, out])=>{
                const held = fonts.get(font);
                if (!held || !out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, held.size);
                return Ok;
            },
        },

        /** Status GdipGetFontStyle(GpFont *font, INT *style) */
        GdipGetFontStyle: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([font, out])=>{
                const held = fonts.get(font);
                if (!held || !out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, held.style);
                return Ok;
            },
        },

        /** Status GdipGetFontUnit(GpFont *font, Unit *unit) */
        GdipGetFontUnit: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([font, out])=>{
                const held = fonts.get(font);
                if (!held || !out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, held.unit);
                return Ok;
            },
        },

        /**
         * Status GdipGetFontHeightGivenDPI(const GpFont *font, REAL dpi, REAL *height):
         * the line spacing, in pixels at that resolution.
         */
        GdipGetFontHeightGivenDPI: {
            argBytes: 12,
            floats: { 1: 'f32' },
            /** @param {number[]} args */
            handler: ([font, dpi, out])=>{
                const held = fonts.get(font);
                if (!held || !out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, spacingPixels(held, bitsFloat(dpi)));
                return Ok;
            },
        },

        /**
         * Status GdipGetFontHeight(const GpFont *font, const GpGraphics *graphics,
         *   REAL *height)
         *
         * The line spacing in the graphics' unit - pixels, a graphics here
         * drawing at the display's resolution in its own; without one, in the
         * font's own unit.
         */
        GdipGetFontHeight: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([font, target, out])=>{
                const held = fonts.get(font);
                if (!held || !out
                    || (target !== 0 && !isGraphics(target)))
                {
                    return InvalidParameter;
                }
                const cell = /** @type {NonNullable<ReturnType<typeof designCell>>} */ (
                    designCell(held.face));
                guest.setF32(out, target !== 0 ? spacingPixels(held, DPI)
                    : held.size * (cell.ascent + cell.descent) / cell.unitsPerEm);
                return Ok;
            },
        },

        /** Status GdipGetLogFontW(GpFont *font, GpGraphics *graphics, LOGFONTW *logfont) */
        GdipGetLogFontW: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([font, , out])=>toLogfont(font, out, true),
        },

        /** Status GdipGetLogFontA(GpFont *font, GpGraphics *graphics, LOGFONTA *logfont) */
        GdipGetLogFontA: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([font, , out])=>toLogfont(font, out, false),
        },

        /**
         * Status GdipNewInstalledFontCollection(GpFontCollection **collection)
         *
         * The one installed collection, the same each time.
         */
        GdipNewInstalledFontCollection: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                if (installed === 0)
                {
                    installed = handle();
                    collections.set(installed, { installed: true, names: [] });
                }
                guest.setPtr(out, installed);
                return Ok;
            },
        },

        /** Status GdipNewPrivateFontCollection(GpFontCollection **collection) */
        GdipNewPrivateFontCollection: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const made = handle();
                collections.set(made, { installed: false, names: [] });
                guest.setPtr(out, made);
                return Ok;
            },
        },

        /** Status GdipDeletePrivateFontCollection(GpFontCollection **collection) */
        GdipDeletePrivateFontCollection: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([at])=>{
                if (!at)
                {
                    return InvalidParameter;
                }
                const collection = guest.ptr(at);
                const held = collections.get(collection);
                if (!held || held.installed)
                {
                    return InvalidParameter;
                }
                collections.delete(collection);
                guest.setPtr(at, 0);
                return Ok;
            },
        },

        /** Status GdipGetFontCollectionFamilyCount(GpFontCollection *collection, INT *count) */
        GdipGetFontCollectionFamilyCount: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([collection, out])=>{
                const held = collections.get(collection);
                if (!held || !out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, (held.installed ? installedNames() : held.names).length);
                return Ok;
            },
        },

        /**
         * Status GdipGetFontCollectionFamilyList(GpFontCollection *collection, INT sought,
         *   GpFontFamily *families[], INT *found)
         *
         * A family of each, up to the number sought.
         */
        GdipGetFontCollectionFamilyList: {
            argBytes: 16,
            /** @param {number[]} args */
            handler: ([collection, sought, out, found])=>{
                const held = collections.get(collection);
                if (!held || !out || !found)
                {
                    return InvalidParameter;
                }
                const names = (held.installed ? installedNames() : held.names)
                    .slice(0, Math.max(0, sought | 0));
                names.forEach((name, i)=>{
                    const made = handle();
                    families.set(made, name);
                    guest.setPtr(out + i * guest.pointerSize, made);
                });
                guest.set32(found, names.length);
                return Ok;
            },
        },

        /**
         * Status GdipPrivateAddFontFile(GpFontCollection *collection, const WCHAR *filename)
         *
         * The families the file holds; a file that is not a font is FileNotFound.
         */
        GdipPrivateAddFontFile: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: async([collection, name])=>{
                const held = collections.get(collection);
                if (!held || held.installed || !name || !host.readFile)
                {
                    return InvalidParameter;
                }
                const bytes = await host.readFile(guest.wstr(name, NAME_BYTES));
                const added = bytes ? fontFamilies(bytes) : [];
                if (added.length === 0)
                {
                    return 10;
                }
                for (const family of added)
                {
                    if (!held.names.includes(family))
                    {
                        held.names.push(family);
                    }
                }
                return Ok;
            },
        },

        /**
         * Status GdipPrivateAddMemoryFont(GpFontCollection *collection, const void *memory,
         *   INT length)
         */
        GdipPrivateAddMemoryFont: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([collection, memory, length])=>{
                const held = collections.get(collection);
                if (!held || held.installed || !memory || (length | 0) <= 0)
                {
                    return InvalidParameter;
                }
                const added = fontFamilies(guest.snapshot(memory, length | 0));
                if (added.length === 0)
                {
                    return 1;
                }
                for (const family of added)
                {
                    if (!held.names.includes(family))
                    {
                        held.names.push(family);
                    }
                }
                return Ok;
            },
        },
    };
    return {
        functions,
        /** A font's face, size, style and unit. @param {number} at */
        font: at=>fonts.get(at >>> 0),
        putLogfont,
        /** A family's face. @param {number} at */
        family: at=>families.get(at >>> 0),
    };
}
