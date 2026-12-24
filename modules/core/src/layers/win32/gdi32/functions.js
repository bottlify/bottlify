/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gdi32 surface a drawing program sets up before it draws anything.
 *
 * This is the bookkeeping half: device contexts, the objects selected into
 * them, and the metrics a program asks about while laying its window out.
 * Nothing here touches a pixel -- blitting, filling and text output need a
 * surface to write to, which is the graphics layer's, not this one's. What this
 * half owns is the state that layer will draw from, and it owns it completely:
 * by the time a rectangle is filled, which brush fills it was decided here.
 *
 * The rules that cost programs their sanity are the object-lifetime ones, and
 * they live in `objects.js`. What is left here is translation: a guest
 * structure into attributes, an index into a device metric, a LOGFONT into the
 * numbers a layout loop divides by.
 */

import { verifyGuestRange, transformGuestRecords } from '../../../system/port.js';
import { createGdiObjects } from './objects.js';
import { DEFAULT_PALETTE_COLORS, createDrawingFunctions } from './drawing.js';
import { copyPath, pathMoved } from './paths.js';
import { createMetafileFunctions } from './metafiles.js';
import { createFontResources } from './font-resources.js';
import {
    DEFAULT_EM_HEIGHT, DESCENT_RATIO, FACES, FF_MODERN, FF_ROMAN, FF_SWISS, FIXED_PITCH,
    INTERNAL_LEADING_RATIO, VARIABLE_PITCH, faceNamed, fontFamilies,
    outlineCell, rasterFace, rasterRealization, scaledAdvances, windowsMetrics,
} from './faces.js';
import { ANSI_PAGE, OEM_PAGE, ansiUnit, decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { DISPLAY_DEVICE_NAME } from '../devices.js';
import { forwarded, wholeAddress } from '../common/pointers.js';
import {
    BITMAP, BITMAPINFOHEADER, LF_FACESIZE, LOGFONT, colorEntryBytes, ddbStride, dibStride,
    isDibHeaderSize, logFontBytes, readBitmapInfoHeader, readLogBrush, readLogFont, readLogPalette,
    readLogPen, paletteEntryToPixel, writePoint, writeSize, writeTextMetrics,
} from './structs.js';
import { readRect } from '../user32/structs.js';
import { floatBits } from '../../../system/floats.js';
import { utf16z } from '../common/utf16.js';
import { signed } from '../../../system/signature.js';

/** ABC: the three widths of one character, A and C the bearings either side of B. */
const ABC_SIZE = 12;

/** Stock object indices, in the order wingdi.h numbers them. */
const WHITE_BRUSH = 0;
const LTGRAY_BRUSH = 1;
const GRAY_BRUSH = 2;
const DKGRAY_BRUSH = 3;
const BLACK_BRUSH = 4;
const NULL_BRUSH = 5;
/** The last hatch style, and the end of the indices CreateHatchBrush takes. */
const HS_DIAGCROSS = 5;
const HS_API_MAX = 12;
const WHITE_PEN = 6;
const BLACK_PEN = 7;
const NULL_PEN = 8;
const OEM_FIXED_FONT = 10;
const ANSI_FIXED_FONT = 11;
const ANSI_VAR_FONT = 12;
/** The OEM code page's character set, the one a console's font is in. */
const OEM_CHARSET = 255;
const SYSTEM_FONT = 13;
const DEVICE_DEFAULT_FONT = 14;
const DEFAULT_PALETTE = 15;
/** The stock brush and pen whose color is the DC's own (SetDCBrushColor, SetDCPenColor). */
const DC_BRUSH = 18;
const DC_PEN = 19;
const SYSTEM_FIXED_FONT = 16;
const DEFAULT_GUI_FONT = 17;

/**
 * The object types GetCurrentObject is asked for and GetObjectType answers.
 * Only the selectable ones are answered by the first.
 */
const OBJ_PEN = 1;
const OBJ_EXTPEN = 11;
const OBJ_BRUSH = 2;
const OBJ_DC = 3;
const OBJ_PAL = 5;
const OBJ_FONT = 6;
const OBJ_BITMAP = 7;
const OBJ_REGION = 8;
const OBJ_MEMDC = 10;
const OBJ_ENHMETADC = 12;
const OBJ_ENHMETAFILE = 13;
const OBJ_METADC = 4;
const OBJ_METAFILE = 9;

/** @type {Record<string, number>} */
const OBJECT_TYPES = {
    pen: OBJ_PEN, brush: OBJ_BRUSH, palette: OBJ_PAL, font: OBJ_FONT, bitmap: OBJ_BITMAP,
    region: OBJ_REGION, enhmetafile: OBJ_ENHMETAFILE, metafile: OBJ_METAFILE,
};

/** Brush styles. BS_PATTERN's hatch field is a bitmap handle instead of an index. */
const BS_SOLID = 0;
const BS_NULL = 1;
const BS_HATCHED = 2;
const BS_PATTERN = 3;
/**
 * A packed DIB's brush: lbHatch the DIB -- an HGLOBAL, read where it locks
 * to, or the address itself -- and lbColor its usage. BS_PATTERN8X8 is
 * BS_PATTERN under an older name.
 */
const BS_DIBPATTERN = 5;
const BS_DIBPATTERNPT = 6;
const BS_PATTERN8X8 = 7;
const BRUSH_STYLES = new Set([BS_SOLID, BS_NULL, BS_HATCHED, BS_PATTERN, BS_DIBPATTERN,
    BS_DIBPATTERNPT, BS_PATTERN8X8]);

/** Pen styles, PS_SOLID through PS_INSIDEFRAME. */
const PS_SOLID = 0;
const PS_NULL = 5;
const PS_INSIDEFRAME = 6;

/** Background modes. */
const TRANSPARENT = 1;
const OPAQUE = 2;

/** Binary raster operations: R2_BLACK through R2_WHITE. */
const R2_BLACK = 1;
const R2_COPYPEN = 13;
const R2_WHITE = 16;

/** Mapping modes: MM_TEXT through MM_ANISOTROPIC. */
/** What a region query answers: an error, or a region that is one rectangle. */

const MM_TEXT = 1;
const MM_ISOTROPIC = 7;
const MM_ANISOTROPIC = 8;

/** The two modes in which the program, not the mode, decides the extents. */
const SCALABLE_MAP_MODES = new Set([MM_ISOTROPIC, MM_ANISOTROPIC]);

/**
 * A right-to-left layout: the device is read from its right edge, x mapped
 * to width - 1 - x after everything else, and the mode reads MM_ANISOTROPIC
 * for as long as it holds (Wine's test_dc_layout).
 */
const LAYOUT_RTL = 0x01;
const GDI_ERROR = 0xffffffff;
/** GetGlyphOutline's formats this layer answers, and the flags it reads past. */
const GGO_METRICS = 0;
const GGO_BITMAP = 1;
/** The gray formats, by the levels their bytes run to: 4, 16 and 64. */
const GGO_GRAY_LEVELS = new Map([[4, 4], [5, 16], [6, 64]]);
const GGO_GLYPH_INDEX = 0x80;
const GGO_UNHINTED = 0x100;
const GLYPHMETRICS_SIZE = 20;
const GGI_MARK_NONEXISTING_GLYPHS = 1;
/** 'cmap' as GetFontData takes a table's tag: its four bytes read little-endian. */
const CMAP_TAG = 0x70616d63;

/**
 * A TrueType 'cmap' table (big-endian, as in a font file) with one subtable,
 * Windows Unicode BMP (platform 3, encoding 1) in format 4: one segment that
 * maps every character from `first` to `last` to the glyph of the same
 * number, and the 0xffff segment that ends every format-4 map.
 *
 * @param {number} first @param {number} last
 * @returns {Uint8Array}
 */
function characterMap(first, last){
    const end = Math.min(last, 0xfffe);
    const segments = 2;
    const subtable = 16 + segments * 8;
    const bytes = new Uint8Array(12 + subtable);
    const view = new DataView(bytes.buffer);
    // The header and the one encoding record.
    view.setUint16(0, 0);
    view.setUint16(2, 1);
    view.setUint16(4, 3);
    view.setUint16(6, 1);
    view.setUint32(8, 12);
    let at = 12;
    const put = (/** @type {number} */ value)=>{
        view.setUint16(at, value);
        at += 2;
    };
    const searchRange = 2 * 2 ** Math.floor(Math.log2(segments));
    put(4);
    put(subtable);
    put(0);
    put(segments * 2);
    put(searchRange);
    put(Math.log2(searchRange / 2));
    put(segments * 2 - searchRange);
    put(end);
    put(0xffff);
    put(0);
    put(first);
    put(0xffff);
    // idDelta 0 maps a character to the glyph of its own number; the last
    // segment's 1 maps 0xffff to glyph 0, as the format asks.
    put(0);
    put(1);
    put(0);
    put(0);
    return bytes;
}
/** GetCharacterPlacement's flag that stops the fit at nMaxExtent. */
const GCP_MAXEXTENT = 0x100000;

/**
 * The fixed modes, by how many logical units make an inch: MM_LOMETRIC's
 * tenths of a millimetre through MM_TWIPS. Each maps that many logical units
 * onto the device's inch with y growing upwards, which is what sets them apart
 * from MM_TEXT's pixels growing down.
 */
const UNITS_PER_INCH = new Map([[2, 254], [3, 2540], [4, 100], [5, 1000], [6, 1440]]);
/** MM_ISOTROPIC starts from MM_LOMETRIC's extents, as Windows starts it. */
const MM_LOMETRIC = 2;

/** What a function that should have returned a COLORREF says when it failed. */
const CLR_INVALID = 0xffffffff;

const WHITE = 0x00ffffff;
const LTGRAY = 0x00c0c0c0;
const GRAY = 0x00808080;
const DKGRAY = 0x00404040;
const BLACK = 0x00000000;

/** ExtTextOut's clip flag, and the plain copy a bitmap is drawn with. */
const ETO_CLIPPED = 0x0004;
const SRCCOPY = 0x00cc0020;
const SRCINVERT = 0x00660046;

/** GetDeviceCaps indices this layer has an answer for. */
const DRIVERVERSION = 0;
const TECHNOLOGY = 2;
const HORZSIZE = 4;
const VERTSIZE = 6;
const HORZRES = 8;
const VERTRES = 10;
const BITSPIXEL = 12;
const PLANES = 14;
const NUMCOLORS = 24;
const RASTERCAPS = 38;
/** TECHNOLOGY of a Windows metafile's DC. */
const DT_METAFILE = 5;
/** The shapes GDI draws on any device itself, whatever the driver does. */
const CURVECAPS = 28;
const LINECAPS = 30;
const POLYGONALCAPS = 32;
/**
 * Every curve, line and polygon capability there is (CC_*, LC_* but
 * LC_NONE's zero, PC_* but PC_NONE's): GDI draws them all, on the display and
 * into a metafile alike, which is what Windows answers for both.
 */
const ALL_CURVE_CAPS = 0x1ff;
const ALL_LINE_CAPS = 0xfe;
const ALL_POLYGONAL_CAPS = 0xff;
const LOGPIXELSX = 88;
const LOGPIXELSY = 90;
const SIZEPALETTE = 104;
const COLORRES = 108;
const COLORMGMTCAPS = 121;

/** CM_GAMMA_RAMP: the device takes a gamma ramp that reaches the picture. */
const CM_GAMMA_RAMP = 0x00000002;

/**
 * RASTERCAPS of a display: block and stretched transfers, DIBs to the device,
 * bitmaps over 64K, big fonts, scaling, flood fill -- every one of which this
 * layer draws. RC_PALETTE is left out, as no device here is a palette device.
 * RC_BITBLT, RC_SCALING, RC_BITMAP64, RC_DI_BITMAP, RC_DIBTODEV, RC_BIGFONT,
 * RC_STRETCHBLT, RC_FLOODFILL, RC_STRETCHDIB, RC_OP_DX_OUTPUT.
 */
const DISPLAY_RASTER_CAPS = 0x0001 | 0x0008 | 0x0010 | 0x0080 | 0x0200 | 0x0400
    | 0x0800 | 0x1000 | 0x2000 | 0x4000;

/** DT_RASDISPLAY: the device is a raster display, not a plotter or a printer. */
const DT_RASDISPLAY = 1;

/** A palette device is one with 256 colours or fewer; nothing here is one. */
const PALETTE_DEPTH = 8;

/**
 * The screen this process believes it has, until something that owns a real one
 * says otherwise. It matches the size user32 gives a window whose position the
 * system chose, so a program that sizes itself to the desktop gets a consistent
 * answer from both.
 */
const DEFAULT_SCREEN = Object.freeze({ width: 640, height: 480, bitsPerPixel: 32 });

/** Pixels per logical inch. 96 is what a Windows display reports at 100% scale. */
const LOGICAL_DPI = 96;

/** Millimetres per inch, for the two metrics that are asked in millimetres. */
const MM_PER_INCH = 25.4;
/** Typographic points per inch, for a font asked for by point size. */
const POINTS_PER_INCH = 72;

/**
 * What the dialog manager averages a font's character width over: both
 * cases of the alphabet, so a face whose capitals are wide is laid out
 * wider than one whose lower case is.
 */
const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Bit depths a bitmap can have. Anything else is not a format GDI knows. */
const BIT_COUNTS = [1, 4, 8, 16, 24, 32];

/** The longest side CreateBitmap takes. */
const MAX_BITMAP_SIDE = 0x7ffffff;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_NOACCESS = 998;
const ERROR_INSUFFICIENT_BUFFER = 122;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_NOT_SUPPORTED = 0xc00000bb;
/** The one display adapter's kernel-mode handle and LUID (D3DKMTOpenAdapterFromDeviceName). */
const KMT_ADAPTER = 0x40000001;
const KMT_ADAPTER_LUID = 0x00001001;

/**
 * Whether CreateDC's or CreateIC's driver and device name the display: the
 * driver "DISPLAY", the display's device name (as EnumDisplayDevices gives
 * it) or none, and the device that device name or none -- not both none.
 * Anything else is a printer or a display there is not.
 *
 * @param {string} driver @param {string} device
 */
const namesDisplay = (driver, device)=>{
    const named = driver.toUpperCase();
    const which = device.toUpperCase();
    if (named === '')
    {
        return which === DISPLAY_DEVICE_NAME || which === 'DISPLAY';
    }
    return (named === 'DISPLAY' || named === DISPLAY_DEVICE_NAME)
        && (which === '' || which === DISPLAY_DEVICE_NAME);
};

/** GetBoundsRect's and SetBoundsRect's flags; DCB_SET is reset and accumulate together. */
/** ExtCreatePen's style word: the line style, and whether the pen is geometric. */
const PS_STYLE_MASK = 0x0000000f;
const PS_USERSTYLE = 7;
const PS_ALTERNATE = 8;
const PS_TYPE_MASK = 0x000f0000;
const PS_GEOMETRIC = 0x00010000;

/** The graphics modes, and ModifyWorldTransform's three ways. */
const GM_COMPATIBLE = 1;
const GM_ADVANCED = 2;
const MWT_IDENTITY = 1;
const MWT_LEFTMULTIPLY = 2;
const MWT_RIGHTMULTIPLY = 3;
const IDENTITY_XFORM = Object.freeze([1, 0, 0, 1, 0, 0]);

const DCB_RESET = 0x0001;
const DCB_ACCUMULATE = 0x0002;
const DCB_SET = DCB_RESET | DCB_ACCUMULATE;
const DCB_ENABLE = 0x0004;
const DCB_DISABLE = 0x0008;

/** SetPolyFillMode's two rules for which parts of a self-crossing polygon are inside. */
const ALTERNATE = 1;
const WINDING = 2;

/** What the print-job calls answer when there is no job: -1 as an int. */
const SP_ERROR = 0xffffffff;

/**
 * COLORADJUSTMENT: twelve 16-bit fields, signed from caContrast on, and the
 * ranges each is documented to keep to. A DC starts at the identity: gamma
 * 1.0 (10000) on every channel, black and white at the ends of their scale.
 */
const COLORADJUSTMENT_SIZE = 24;
const CA_FLAGS = 0x0003;
const ILLUMINANT_MAX_INDEX = 8;
const COLOR_ADJUSTMENT_RANGES = Object.freeze([
    [0, ILLUMINANT_MAX_INDEX],
    [2500, 65000], [2500, 65000], [2500, 65000],
    [0, 4000], [6000, 10000],
    [-100, 100], [-100, 100], [-100, 100], [-100, 100],
]);
const DEFAULT_COLOR_ADJUSTMENT = Object.freeze(
    [COLORADJUSTMENT_SIZE, 0, 0, 10000, 10000, 10000, 0, 10000, 0, 0, 0, 0]);
/**
 * The D3DDDIFORMATs a DC can be made over, with the depth each is and the
 * masks a sixteen-bit one needs where it is not 5-5-5.
 *
 * @type {Map<number, { bitCount: number, masks?: number[] }>}
 */
const KMT_FORMATS = new Map([
    [20, { bitCount: 24 }], // R8G8B8
    [21, { bitCount: 32 }], // A8R8G8B8
    [22, { bitCount: 32 }], // X8R8G8B8
    [23, { bitCount: 16, masks: [0xf800, 0x07e0, 0x001f] }], // R5G6B5
    [24, { bitCount: 16 }], // X1R5G5B5
    [25, { bitCount: 16 }], // A1R5G5B5
    [41, { bitCount: 8 }], // P8
]);

/**
 * Depths a device context over somebody else's surface can be made at.
 * A palettised primary is the common one for a program of this era, which is
 * why eight is here at all; the drawing half has no path for the rest.
 */
const SURFACE_DC_DEPTHS = new Set([8, 16, 32]);

/** BITMAPINFOHEADER compressions a DIB section can be backed by plain memory. */
const BI_RGB = 0;
const BI_BITFIELDS = 3;

/** BI_JPEG and BI_PNG: an image file for a printer, never a bitmap's rows. */
const IMAGE_COMPRESSIONS = new Set([4, 5]);

/**
 * iUsage: the colour table is colours; it is palette indices; or there is no
 * table, and each pixel is a palette index itself.
 */
const DIB_RGB_COLORS = 0;
const DIB_PAL_COLORS = 1;
const DIB_PAL_INDICES = 2;

/** Entries an indexed DIB's colour table holds, by depth. */
const colorTableSize = (/** @type {number} */ bitCount)=>1 << bitCount;

/**
 * Font metrics with no font engine behind them.
 *
 * These are estimates, used when the build has no rasteriser to measure a
 * real face with. They are chosen so that the numbers a program divides by
 * are self-consistent -- ascent plus descent is the cell height, a string is
 * its length times the average width -- because a layout that adds up is what
 * code depends on, far more than the exact numbers. Every face is treated as
 * fixed-pitch for the same reason. With an engine, its measurements overlay
 * these field for field, and a string is as wide as the engine draws it. The
 * vertical shares are faces.js's, which GDI+ estimates a family's metrics by.
 */
const WIDTH_RATIO = 0.5;

/** FW_NORMAL, which a LOGFONT weight of zero means. */
const FW_NORMAL = 400;

/**
 * Character sets. DEFAULT_CHARSET is a request, never a font's own: a font
 * asked for with it is realised in the ANSI set, which is Windows-1252 here,
 * the code page the font engine draws a program's bytes in.
 */
const ANSI_CHARSET = 0;
const DEFAULT_CHARSET = 1;
const HEBREW_CHARSET = 177;
const ARABIC_CHARSET = 178;
/** SHIFTJIS, HANGUL, JOHAB, GB2312 and CHINESEBIG5: the double-byte sets. */
const DBCS_CHARSETS = new Set([128, 129, 130, 134, 136]);

/**
 * The character sets TranslateCharsetInfo knows, each with the ANSI code page
 * it stands for and the bit of FONTSIGNATURE.fsCsb[0] that names it -- the
 * code-page bits the FONTSIGNATURE documentation lists, in its order.
 *
 * @type {readonly { charSet: number, codePage: number, bit: number }[]}
 */
const CHARSET_TABLE = Object.freeze([
    { charSet: 0, codePage: 1252, bit: 0 },
    { charSet: 238, codePage: 1250, bit: 1 },
    { charSet: 204, codePage: 1251, bit: 2 },
    { charSet: 161, codePage: 1253, bit: 3 },
    { charSet: 162, codePage: 1254, bit: 4 },
    { charSet: 177, codePage: 1255, bit: 5 },
    { charSet: 178, codePage: 1256, bit: 6 },
    { charSet: 186, codePage: 1257, bit: 7 },
    { charSet: 163, codePage: 1258, bit: 8 },
    { charSet: 222, codePage: 874, bit: 16 },
    { charSet: 128, codePage: 932, bit: 17 },
    { charSet: 134, codePage: 936, bit: 18 },
    { charSet: 129, codePage: 949, bit: 19 },
    { charSet: 136, codePage: 950, bit: 20 },
    { charSet: 130, codePage: 1361, bit: 21 },
    { charSet: 2, codePage: 42, bit: 31 },
]);

/** GetFontLanguageInfo's answers. */
const GCP_DBCS = 0x0001;
const GCP_REORDER = 0x0002;
const GCP_ERROR = 0x8000;

/** FONTSIGNATURE: four DWORDs of Unicode subranges, two of code pages. */
const FONTSIGNATURE_SIZE = 24;

/**
 * TMPF_FIXED_PITCH, whose name is the opposite of its meaning: the bit is set
 * for a variable-pitch font and clear for a fixed-pitch one.
 */
const TMPF_FIXED_PITCH = 0x01;
/**
 * TMPF_VECTOR: a font drawn from outlines at any size rather than from
 * bitmaps at one, which every face here is. TMPF_TRUETYPE is not claimed
 * with it, since no face has the tables a TrueType font would.
 */
const TMPF_VECTOR = 0x02;

/** The character range a metric describes, and the two special characters in it. */
const FIRST_CHAR = 0x20;
const LAST_CHAR = 0xff;
const DEFAULT_CHAR = 0x1f;
const BREAK_CHAR = 0x20;

/** How far a file name is read: Windows' MAX_PATH, in characters. */
const MAX_PATH_CHARS = 260;

/** Nothing bounds a face name but the field it came out of. */
const MAX_FACE_NAME = 64;

/**
 * ENUMLOGFONTEX: a LOGFONT, then the full name, the style and the script, in
 * characters of the LOGFONT's own width.
 */
const LF_FULLFACESIZE = 64;
/** NEWTEXTMETRICEX, the larger of the two structures an enumeration's second pointer names. */
const NEWTEXTMETRICEXA_SIZE = 96;
const NEWTEXTMETRICEXW_SIZE = 100;

/**
 * An enumerated face's FontType: TRUETYPE_FONTTYPE, as the system faces these
 * stand for (Tahoma, Arial, Times New Roman) are on Windows. A program that
 * keeps only the TrueType faces it is told of -- a text layout's font map, a
 * font picker -- otherwise keeps none and has nothing to draw text with. The
 * faces are still drawn here, not from a file: TEXTMETRIC says TMPF_VECTOR
 * only, and of the tables GetFontData answers only 'cmap'.
 */
const ENUMERATED_FONTTYPE = 0x0004;
/** A bitmap face's FontType: one enumerated once for each size it has. */
const RASTER_FONTTYPE = 0x0001;

/**
 * @typedef {Object} GdiHost
 * @property {(handle: number) => number} [lockGlobal]
 *     The address an HGLOBAL's bytes are at - a moveable handle's block, a
 *     fixed one itself - as GlobalLock answers it.
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ open: (type: string, object: any) => number,
 *              close: (handle: number) => any }} handles
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => void }} surfaces
 *           Where the bits of a DIB section come from. This layer decides how
 *           many bytes a format needs; it never decides where they live.
 * @property {(name: string, length: number) => { bytes: Uint8Array, release: () => void }} hold
 *           Memory an object keeps for its life, held in the run's cache (the cache's `hold`):
 *           a device-dependent bitmap's bits and a pattern brush's copy of them, which the
 *           program has no address for. `NoRoom` where the cache has none.
 * @property {{ width: number, height: number, bitsPerPixel: number }} [screen]
 *           What GetDeviceCaps reports for a display DC.
 * @property {(api: string, detail: string) => void} [divergence]
 *           Where a call that does less than the real one says so.
 * @property {import('./drawing.js').DrawingServices} [graphics]
 *           Where pixels go. Absent in a build that cannot draw, and every
 *           entry point that needs it then fails truthfully.
 * @property {(entry: number, args: number[], thread?: any) => Promise<number>} [call]
 *           Calls the program back, as an enumeration's callback is called.
 *           Absent in a build that cannot, where nothing is enumerated.
 * @property {() => any} [callerThread]
 *           The thread whose call is being answered, which a callback runs on.
 * @property {(code: number) => void} [setLastError]
 *           The calling thread's last error, for the calls documented to set it.
 * @property {(hdc: number) => void} [windowContextCurrent]
 *           Brings a window's context up to where its window now is and what
 *           of it shows, before it draws: the window manager's to say.
 * @property {import('./font-resources.js').FontResourceHost['withHeldFile']} [withHeldFile]
 *           A font file a program adds, read into the process while it loads.
 * @property {(path: string) => string} [fullPath]
 *           A path as the program's current directory makes it absolute.
 * @property {(address: number, length: number) => boolean} [canWrite]
 *           Whether the program's buffer can take that many bytes. A gdi32
 *           call probes its out buffer and fails with ERROR_NOACCESS; writing
 *           regardless takes the whole run down with it. Absent, every buffer
 *           is taken to be good.
 */

/**
 * Builds the function table: name -> { argBytes, handler }.
 *
 * `argBytes` is the size of the argument list the guest compiled against. All
 * of gdi32 is stdcall, the bridge's default, so none of them says so.
 *
 * @param {GdiHost} host
 */
export function createGdiFunctions(host){
    const { guest } = host;
    const objects = createGdiObjects(host.handles);
    const screen = host.screen ?? DEFAULT_SCREEN;
    /** The display mode GdiEntry13 saw last, and its count of changes. */
    const displayMode = { seen: '', uniqueness: 0 };
    /** @type {Map<number, any>} */
    const contexts = new Map();

    /** @param {number} handle @returns {any | null} */
    const dcOf = handle=>contexts.get(handle >>> 0) ?? null;

    /**
     * @typedef {{ handle: number, slot: number, indices: number[], table: number[] }} PaletteLink
     */

    /**
     * A section can outlive its palette. Check the link's identity in case the
     * palette handle has since been reused, then fill the hole with the last link.
     *
     * @this {{ paletteLink: PaletteLink }}
     */
    function unlinkPalette(){
        const link = this.paletteLink;
        const links = objects.get(link.handle)?.attributes?.dependents;
        if (links?.[link.slot] === link)
        {
            const last = links.pop();
            if (last !== link)
            {
                links[link.slot] = last;
                last.slot = link.slot;
            }
        }
    }

    /**
     * The colours of an indexed DIB as 0x00RRGGBB. Only a section keeps its
     * palette indices for later changes to the selected palette. A missing
     * entry in a short table is black.
     *
     * @param {number} at @param {number} count @param {number} usage @param {any} dc
     * @param {number} [entryBytes]  Four for RGBQUAD or three for RGBTRIPLE.
     * @param {PaletteLink} [link] @param {number} [size]
     * @returns {number[]}
     */
    const readColorTable = (at, count, usage, dc, entryBytes = 4, link, size = count)=>{
        const colors = link?.table ?? [];
        if (usage === DIB_PAL_COLORS || usage === DIB_PAL_INDICES)
        {
            const record = objects.get(dc?.palette ?? 0);
            const entries = record?.attributes.entries ?? [];
            const raw = usage === DIB_PAL_COLORS;
            if (raw)
            {
                verifyGuestRange(guest, at, count * 2);
            }
            for (let index = 0; index < count; index++)
            {
                const entry = (raw ? guest.u16(at + index * 2) : index)
                    % Math.max(1, entries.length);
                link?.indices.push(entry);
                colors.push(paletteEntryToPixel(entries[entry] ?? 0));
            }
        }
        else
        {
            verifyGuestRange(guest, at, count * entryBytes);
            for (let offset = 0; offset < count * entryBytes; offset += entryBytes)
            {
                const entry = at + offset;
                colors.push(entryBytes === 4 ? guest.u32(entry) & 0xffffff
                    : guest.u16(entry) | guest.u8(entry + 2) << 16);
            }
        }
        while (colors.length < size)
        {
            colors.push(0);
        }
        return colors;
    };

    /**
     * The colour table of the DIB section selected into a DC, or null when
     * what is selected has none: only an indexed DIB section carries one.
     *
     * @param {number} hdc
     * @returns {number[] | null}
     */
    const colorTableOf = hdc=>{
        const dc = dcOf(hdc);
        const bitmap = dc ? objects.get(dc.bitmap) : null;
        return bitmap && bitmap.attributes.section && bitmap.attributes.palette
            ? bitmap.attributes.palette
            : null;
    };

    /**
     * The stock objects, created once and handed back by index forever. They are
     * built lazily so that a process that never asks for one never has one.
     *
     * @type {Map<number, number>}
     */
    const stock = new Map();

    /** @param {number} index @returns {{ type: any, attributes: any } | null} */
    const stockDefinition = index=>{
        switch (index){
            case WHITE_BRUSH:
                return { type: 'brush', attributes: { style: BS_SOLID, color: WHITE, hatch: 0 } };
            case LTGRAY_BRUSH:
                return { type: 'brush', attributes: { style: BS_SOLID, color: LTGRAY, hatch: 0 } };
            case GRAY_BRUSH:
                return { type: 'brush', attributes: { style: BS_SOLID, color: GRAY, hatch: 0 } };
            case DKGRAY_BRUSH:
                return { type: 'brush', attributes: { style: BS_SOLID, color: DKGRAY, hatch: 0 } };
            case BLACK_BRUSH:
                return { type: 'brush', attributes: { style: BS_SOLID, color: BLACK, hatch: 0 } };
            case NULL_BRUSH:
                return { type: 'brush', attributes: { style: BS_NULL, color: 0, hatch: 0 } };
            case WHITE_PEN:
                return { type: 'pen', attributes: { style: 0, width: 1, color: WHITE } };
            case BLACK_PEN:
                return { type: 'pen', attributes: { style: 0, width: 1, color: BLACK } };
            case NULL_PEN:
                return { type: 'pen', attributes: { style: PS_NULL, width: 1, color: BLACK } };
            // Drawn in the DC's default colors, white and black: the color a
            // DC was given by SetDCBrushColor or SetDCPenColor is kept and
            // answered, not drawn with (a divergence, said when one is set).
            case DC_BRUSH:
                return { type: 'brush', attributes: { style: BS_SOLID, color: WHITE, hatch: 0 } };
            case DC_PEN:
                return { type: 'pen', attributes: { style: 0, width: 1, color: BLACK } };
            case SYSTEM_FONT:
            case DEVICE_DEFAULT_FONT:
                return { type: 'font',
                    attributes: logFont({ height: 16, weight: 700, faceName: 'System' }) };
            case SYSTEM_FIXED_FONT:
                return { type: 'font',
                    attributes: logFont({ height: 16, pitchAndFamily: 1, faceName: 'Fixedsys' }) };
            // The ANSI code page's bitmap faces at 12, which realise at their
            // 13-pixel sizes, and the OEM one a console draws in.
            case ANSI_FIXED_FONT:
                return { type: 'font', attributes: logFont({ height: 12, width: 9,
                    weight: FW_NORMAL, pitchAndFamily: FF_MODERN | FIXED_PITCH,
                    faceName: 'Courier' }) };
            case ANSI_VAR_FONT:
                return { type: 'font', attributes: logFont({ height: 12, width: 9,
                    weight: FW_NORMAL, pitchAndFamily: FF_SWISS | VARIABLE_PITCH,
                    faceName: 'MS Sans Serif' }) };
            case OEM_FIXED_FONT:
                return { type: 'font', attributes: logFont({ height: 12, width: 8,
                    weight: FW_NORMAL, charSet: OEM_CHARSET,
                    pitchAndFamily: FF_MODERN | FIXED_PITCH, faceName: 'Terminal' }) };
            case DEFAULT_GUI_FONT:
                return { type: 'font',
                    attributes: logFont({ height: -11, weight: FW_NORMAL,
                        faceName: 'MS Shell Dlg' }) };
            case DEFAULT_PALETTE:
                // PALETTEENTRYs, red in the low byte.
                return { type: 'palette', attributes: { version: 0x300,
                    entries: DEFAULT_PALETTE_COLORS.map(pixel=>((pixel & 0xff) << 16
                        | (pixel & 0xff00) | (pixel >>> 16) & 0xff) >>> 0) } };
            default:
                return null;
        }
    };

    /**
     * SetDCBrushColor or SetDCPenColor: the color the DC's DC_BRUSH or DC_PEN
     * stands for; answers the one before, CLR_INVALID for a handle that is
     * no DC.
     *
     * @param {'Brush' | 'Pen'} kind @param {'dcBrushColor' | 'dcPenColor'} field
     */
    const setDcColor = (kind, field)=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [handle, color])=>{
            const dc = dcOf(handle);
            if (!dc)
            {
                return CLR_INVALID;
            }
            const previous = dc[field];
            dc[field] = color >>> 0;
            host.divergence?.(`SetDC${kind}Color`,
                `DC_${kind.toUpperCase()} draws in its default color, not the one set`);
            return previous;
        },
    });

    /**
     * A LOGFONT with everything the guest did not say filled in. The stock fonts
     * are described the same way a created one is, so that one estimator covers
     * both.
     *
     * @param {Partial<import('./structs.js').LogFontFields>} fields
     * @returns {import('./structs.js').LogFontFields}
     */
    function logFont(fields){
        return {
            height: 0, width: 0, escapement: 0, orientation: 0, weight: 0,
            italic: 0, underline: 0, strikeOut: 0, charSet: 0, outPrecision: 0,
            clipPrecision: 0, quality: 0, pitchAndFamily: 0, faceName: '',
            ...fields,
        };
    }

    /** @param {number} index @returns {number} the stock handle, or zero */
    const stockObject = index=>{
        const existing = stock.get(index);
        if (existing !== undefined)
        {
            return existing;
        }
        const definition = stockDefinition(index);
        if (!definition)
        {
            return 0;
        }
        const handle = objects.defineStock(definition.type, definition.attributes);
        stock.set(index, handle);
        return handle;
    };

    /**
     * The slots a DC selects objects into, in the order a snapshot lists them.
     * A GDI object's type is also the name of the slot it goes in, which is what
     * makes SelectObject one line rather than a switch.
     */
    const SLOTS = ['pen', 'brush', 'font', 'bitmap', 'palette'];

    /** @param {any} dc @param {(handle: number) => void} action */
    const forEachSelection = (dc, action)=>SLOTS.forEach(slot=>action(dc[slot]));

    /**
     * What a DC draws onto: the screen for a display DC, the selected bitmap for
     * a memory one. It is what the device metrics describe and what a compatible
     * bitmap is compatible with.
     *
     * @param {any} dc
     * @returns {{ width: number, height: number, bitCount: number }}
     */
    const surfaceOf = dc=>{
        if (dc.kind !== 'memory')
        {
            return { width: screen.width, height: screen.height, bitCount: screen.bitsPerPixel };
        }
        const bitmap = objects.get(dc.bitmap);
        return bitmap
            ? bitmap.attributes
            : { width: 1, height: 1, bitCount: 1 };
    };

    /** @typedef {{ left: number, top: number, right: number, bottom: number }} Rect */

    // A DC is its own drawable. The client follows the window, a memory
    // DC follows the selected bitmap, and a pbuffer has its own size.
    /** @param {any} dc */
    const drawableSize = dc=>dc.kind === 'memory' ? objects.get(dc.bitmap)?.attributes : screen;
    const drawable = {
        /** @this {any} */
        get memory(){
            return this.kind === 'memory';
        },
        /** @this {any} */
        get width(){
            const client = this.client;
            return client ? client.right - client.left
                : drawableSize(this)?.width ?? 1;
        },
        /** @this {any} */
        get height(){
            const client = this.client;
            return client ? client.bottom - client.top
                : drawableSize(this)?.height ?? 1;
        },
    };

    /**
     * @param {number} window  Zero for the screen, which is a window like any other here.
     * @param {'window' | 'memory' | 'display'} kind
     */
    const createContext = (window, kind)=>{
        const dc = {
            __proto__: drawable,
            hdc: 0,
            window,
            kind,
            /** @type {string | null} The drawable's pixel format belongs to this key. */
            key: null,
            /** @type {Rect | null} The client area even when bounds include the frame. */
            client: null,
            /**
             * Where on the screen a window context draws, or null for all of
             * it. The drawing layer binds the context to that view.
             *
             * @type {{ left: number, top: number, right: number, bottom: number } | null}
             */
            bounds: null,
            /** Whether it draws the desktop's background, under every window. */
            background: false,
            /** The bitmap a surface's DC brought with it, and takes away again. */
            defaultBitmap: 0,
            /**
             * A pbuffer is read on the graphics worker. Only the pbuffer's
             * own fields travel there, never the DC or its GDI selections.
             * @type {{ key: string, window: number, width: number, height: number,
             *     memory: boolean } | null}
             */
            pbuffer: null,
            pen: stockObject(BLACK_PEN),
            brush: stockObject(WHITE_BRUSH),
            font: stockObject(SYSTEM_FONT),
            bitmap: 0,
            palette: stockObject(DEFAULT_PALETTE),
            textColor: BLACK,
            bkColor: WHITE,
            /** The colors DC_BRUSH and DC_PEN stand for in this DC. */
            dcBrushColor: WHITE,
            dcPenColor: BLACK,
            bkMode: OPAQUE,
            rop2: R2_COPYPEN,
            textAlign: 0,
            mapMode: MM_TEXT,
            layout: 0,
            /** Whether the program selected a clip, which GetClipRgn answers. */
            clipSelected: false,
            /** SetTextCharacterExtra's spacing, in logical units. */
            characterExtra: 0,
            /** The miter limit, a FLOAT's value; 10 until the program sets one. */
            miterLimit: 10,
            polyFillMode: ALTERNATE,
            /** SetBrushOrgEx's origin, which the drawing context is given when bound. */
            brushOrg: { x: 0, y: 0 },
            /** SetMapperFlags' flags, which only the font mapper would read. */
            mapperFlags: 0,
            /** SetColorAdjustment's COLORADJUSTMENT, as its twelve fields. */
            colorAdjustment: DEFAULT_COLOR_ADJUSTMENT,
            viewportOrg: { x: 0, y: 0 },
            windowOrg: { x: 0, y: 0 },
            viewportExt: { cx: 1, cy: 1 },
            windowExt: { cx: 1, cy: 1 },
            position: { x: 0, y: 0 },
            /** GetBoundsRect's accumulated bounding rectangle, or null. */
            boundingRect: null,
            /** GetBoundsRect's accumulation state: DCB_ENABLE, DCB_DISABLE, or none. */
            boundsState: 0,
            /** @type {any[]} */
            saved: [],
            /**
             * Which kind of metafile a Create made it for, whose Close alone
             * ends it; false for any other DC.
             *
             * @type {false | 'enhmetafile' | 'metafile'}
             */
            metafile: false,
            /**
             * The path BeginPath opened, until it is used or thrown away.
             *
             * @type {import('./paths.js').Path | null}
             */
            path: null,
        };
        dc.hdc = host.handles.open('dc', dc);
        forEachSelection(dc, handle=>objects.retain(handle));
        contexts.set(dc.hdc, dc);
        return dc;
    };

    /**
     * Ends a DC: its selections and every state it still had saved let go of
     * whatever they were holding, so that objects the program created become
     * deletable again.
     *
     * @param {any} dc
     */
    const destroyContext = dc=>{
        if (dc.recorder)
        {
            metafiles.finishRecording(dc);
        }
        forEachSelection(dc, handle=>objects.release(handle));
        for (const state of dc.saved)
        {
            forEachSelection(state, handle=>objects.release(handle));
        }
        dc.saved.length = 0;
        // The bitmap over somebody else's surface is the DC's own, not the
        // program's: nobody else can have a handle to delete it.
        objects.remove(dc.defaultBitmap);
        contexts.delete(dc.hdc);
        host.handles.close(dc.hdc);
    };

    /**
     * CreateEnhMetaFileA and W, which differ only in the file name this build
     * does not write.
     *
     * @param {number} reference @param {number} filename @param {string} api
     * @param {'enhmetafile' | 'metafile'} [kind]  which Close ends it
     */
    const createEnhMetaFile = (reference, filename, api, kind = 'enhmetafile',
        { frame = 0, description = 0, wide = false } = {})=>
    {
        if ((reference >>> 0) !== 0 && !dcOf(reference))
        {
            return 0;
        }
        if ((filename >>> 0) !== 0)
        {
            host.divergence?.(api, 'a metafile on disk is not written; refused');
            host.setLastError?.(ERROR_NOT_SUPPORTED);
            return 0;
        }
        if (kind === 'metafile')
        {
            host.divergence?.(api, 'drawing on the metafile DC is not recorded; it closes empty');
        }
        const dc = createContext(0, 'memory');
        select(dc, defaultBitmap());
        dc.metafile = kind;
        if (kind === 'enhmetafile')
        {
            metafiles.startRecording(dc, {
                frame: (frame >>> 0) === 0 ? null : (()=>{
                    const { left, top, right, bottom } = readRect(guest, frame >>> 0);
                    return { left: Math.min(left, right), top: Math.min(top, bottom),
                        right: Math.max(left, right), bottom: Math.max(top, bottom) };
                })(),
                description: (description >>> 0) === 0 ? '' : descriptionAt(description, wide),
            });
        }
        return dc.hdc;
    };

    /**
     * CreateEnhMetaFile's description: the application's name and the
     * picture's, each ending in a NUL, the second followed by another.
     *
     * @param {number} address @param {boolean} wide
     */
    const descriptionAt = (address, wide)=>{
        let text = '';
        for (let at = 0, nuls = 0; nuls < 2 && text.length < 1024; at++)
        {
            const character = wide ? String.fromCharCode(guest.u16(address + at * 2))
                : String.fromCharCode(ansiUnit(guest.u8(address + at)));
            nuls = character === '\0' ? nuls + 1 : 0;
            text += character;
        }
        return text;
    };

    /** @param {any} dc @returns {any} a copy of everything SaveDC remembers */
    const snapshot = dc=>({
        pen: dc.pen,
        brush: dc.brush,
        font: dc.font,
        bitmap: dc.bitmap,
        palette: dc.palette,
        textColor: dc.textColor,
        bkColor: dc.bkColor,
        bkMode: dc.bkMode,
        rop2: dc.rop2,
        textAlign: dc.textAlign,
        mapMode: dc.mapMode,
        layout: dc.layout,
        characterExtra: dc.characterExtra,
        miterLimit: dc.miterLimit,
        polyFillMode: dc.polyFillMode,
        brushOrg: { ...dc.brushOrg },
        mapperFlags: dc.mapperFlags,
        colorAdjustment: dc.colorAdjustment,
        viewportOrg: { ...dc.viewportOrg },
        windowOrg: { ...dc.windowOrg },
        viewportExt: { ...dc.viewportExt },
        windowExt: { ...dc.windowExt },
        position: { ...dc.position },
        clip: dc.clip ? { ...dc.clip } : null,
        clipRects: dc.clipRects ?? null,
        clipSelected: dc.clipSelected,
        // The path is the DC's state like any other: a path open when SaveDC
        // was called is open again after RestoreDC (Wine's test_path_state).
        path: dc.path ? copyPath(dc.path) : null,
        stretchMode: dc.stretchMode,
        graphicsMode: dc.graphicsMode,
        world: dc.world ?? null,
        arcDirection: dc.arcDirection,
        justification: dc.justification,
        meta: dc.meta ?? null,
    });

    /**
     * @param {any} dc
     * @param {number} handle
     * @returns {number} what SelectObject reports
     */
    const select = (dc, handle)=>{
        const record = objects.get(handle);
        if (!record || !SLOTS.includes(record.type))
        {
            return 0;
        }
        if (record.type === 'palette')
        {
            // A palette is selected by SelectPalette, which realises it against
            // the device; SelectObject is documented to fail on one.
            return 0;
        }
        if (record.type === 'bitmap' && dc[record.type] !== handle)
        {
            // Two DCs sharing one bitmap means two sets of drawing state writing
            // the same pixels, so Windows lets exactly one of them have it -- and
            // a display DC already draws to the screen. The stock pixel every
            // memory DC starts with is the one bitmap in all of them at once.
            if (dc.kind !== 'memory' || (record.selectCount > 0 && !record.stock))
            {
                return 0;
            }
        }
        const previous = dc[record.type];
        objects.retain(handle);
        objects.release(previous);
        dc[record.type] = handle;
        if (record.type === 'bitmap')
        {
            // The pixels the context was drawing into were the old bitmap's;
            // the next draw binds it to the new one's.
            dc.boundSurface = null;
        }
        return previous;
    };

    /**
     * @param {any} dc
     * @param {any} state
     */
    const applyState = (dc, state)=>{
        for (const slot of SLOTS)
        {
            objects.release(dc[slot]);
            dc[slot] = state[slot];
        }
        dc.textColor = state.textColor;
        dc.bkColor = state.bkColor;
        dc.bkMode = state.bkMode;
        dc.rop2 = state.rop2;
        dc.textAlign = state.textAlign;
        dc.mapMode = state.mapMode;
        dc.layout = state.layout;
        dc.characterExtra = state.characterExtra;
        dc.miterLimit = state.miterLimit;
        dc.polyFillMode = state.polyFillMode;
        dc.brushOrg = state.brushOrg;
        dc.mapperFlags = state.mapperFlags;
        dc.colorAdjustment = state.colorAdjustment;
        dc.viewportOrg = state.viewportOrg;
        dc.windowOrg = state.windowOrg;
        dc.viewportExt = state.viewportExt;
        dc.windowExt = state.windowExt;
        dc.position = state.position;
        dc.clip = state.clip;
        dc.clipRects = state.clipRects;
        dc.clipSelected = state.clipSelected;
        dc.path = state.path;
        dc.stretchMode = state.stretchMode;
        dc.graphicsMode = state.graphicsMode;
        dc.world = state.world;
        dc.arcDirection = state.arcDirection;
        dc.justification = state.justification;
        dc.meta = state.meta;
    };

    /**
     * Sets one of the DC's points and reports the previous value through the out
     * parameter every one of these calls carries. The current position is one of
     * them: MoveToEx differs from SetViewportOrgEx only in which point it moves.
     *
     * @param {number[]} args  hdc, then the two coordinates, then the out pointer.
     * @param {'viewportOrg' | 'windowOrg' | 'position'} field
     */
    const setOrigin = (args, field)=>{
        const [handle, x, y, out] = args;
        const dc = dcOf(handle);
        if (!dc)
        {
            return 0;
        }
        if ((out >>> 0) !== 0)
        {
            writePoint(guest, out, dc[field]);
        }
        dc[field] = { x: x | 0, y: y | 0 };
        return 1;
    };

    /**
     * Reads one of those points back: GetCurrentPositionEx and the origin
     * getters, which fail with nowhere to write.
     *
     * @param {number[]} args  hdc, then the out pointer.
     * @param {'viewportOrg' | 'windowOrg' | 'position'} field
     */
    const getOrigin = ([handle, out], field)=>{
        const dc = dcOf(handle);
        if (!dc || (out >>> 0) === 0)
        {
            return 0;
        }
        writePoint(guest, out >>> 0, dc[field]);
        return 1;
    };

    /**
     * The print-job calls on a DC that is not a printer's -- which is every
     * DC here: CreateDC opens only the display, and this machine has no
     * printer. Windows refuses them on a display or memory DC with SP_ERROR
     * and the handle as the reason, so a program's print command fails the
     * way it does with no printer installed rather than printing nowhere.
     */
    const noPrintJob = ()=>{
        host.setLastError?.(ERROR_INVALID_HANDLE);
        return SP_ERROR;
    };

    /**
     * CopyMetaFileA and W. A copy in memory is a new metafile holding what
     * the source does; one on disk is refused as CreateMetaFile refuses one.
     *
     * @param {number[]} args @param {string} api
     */
    const copyMetaFile = ([source, file], api)=>{
        const record = objects.get(source);
        if (record?.type !== 'metafile')
        {
            host.setLastError?.(ERROR_INVALID_HANDLE);
            return 0;
        }
        if ((file >>> 0) !== 0)
        {
            host.divergence?.(api, 'a metafile on disk is not written; refused');
            host.setLastError?.(ERROR_NOT_SUPPORTED);
            return 0;
        }
        return objects.create('metafile', { ...record.attributes });
    };

    /**
     * @param {number[]} args  hdc, then the two extents, then the out pointer.
     * @param {'viewportExt' | 'windowExt'} field
     */
    const setExtent = (args, field)=>{
        const [handle, cx, cy, out] = args;
        const dc = dcOf(handle);
        if (!dc)
        {
            return 0;
        }
        if ((out >>> 0) !== 0)
        {
            writeSize(guest, out, dc[field]);
        }
        // Every other mapping mode fixes its own extents; the call still
        // succeeds and still reports the previous pair, it just changes nothing.
        if (SCALABLE_MAP_MODES.has(dc.mapMode))
        {
            // A zero extent would divide by zero in every mapping after it.
            if ((cx | 0) === 0 || (cy | 0) === 0)
            {
                return 0;
            }
            dc[field] = { cx: cx | 0, cy: cy | 0 };
            keepIsotropic(dc);
        }
        return 1;
    };

    /**
     * In MM_ISOTROPIC a logical unit is the same size both ways, so the
     * viewport extent is shrunk along whichever axis would stretch it more
     * than the other, its sign kept (MSDN SetMapMode; Wine's mapping.c
     * test_SetWindowExt and test_SetViewportExt).
     *
     * @param {any} dc
     */
    const keepIsotropic = dc=>{
        if (dc.mapMode !== MM_ISOTROPIC)
        {
            return;
        }
        const viewport = dc.viewportExt;
        const window = dc.windowExt;
        const across = Math.abs(viewport.cx * window.cy);
        const down = Math.abs(viewport.cy * window.cx);
        if (across === 0 || down === 0 || across === down)
        {
            return;
        }
        dc.viewportExt = across > down
            ? { cx: Math.sign(viewport.cx) * Math.round(Math.abs(viewport.cx) * down / across),
                cy: viewport.cy }
            : { cx: viewport.cx,
                cy: Math.sign(viewport.cy) * Math.round(Math.abs(viewport.cy) * across / down) };
    };

    /**
     * ScaleViewportExtEx and ScaleWindowExtEx: the extent multiplied by
     * xNum/xDenom and yNum/yDenom, the previous one reported, in the modes
     * whose extents a program may set; a zero denominator is a failure.
     *
     * @param {number[]} args @param {'viewportExt' | 'windowExt'} field
     */
    const scaleExtent = ([handle, xNum, xDenom, yNum, yDenom, out], field)=>{
        const dc = dcOf(handle);
        if (!dc || (xDenom | 0) === 0 || (yDenom | 0) === 0)
        {
            return 0;
        }
        if ((out >>> 0) !== 0)
        {
            writeSize(guest, out >>> 0, dc[field]);
        }
        if (!SCALABLE_MAP_MODES.has(dc.mapMode))
        {
            return 1;
        }
        const cx = Math.trunc(dc[field].cx * (xNum | 0) / (xDenom | 0));
        const cy = Math.trunc(dc[field].cy * (yNum | 0) / (yDenom | 0));
        if (cx === 0 || cy === 0)
        {
            return 0;
        }
        dc[field] = { cx, cy };
        keepIsotropic(dc);
        return 1;
    };

    /**
     * A UTF-16 string out of guest memory: `count` code units when `counted`,
     * as the text calls take them unterminated, else up to a terminator
     * within that many.
     *
     * @param {number} address @param {number} count @param {boolean} [counted]
     */
    const wideText = (address, count, counted = false)=>{
        const at = wholeAddress(address);
        const length = Math.max(0, count) * 2;
        if (!counted && length)
        {
            verifyGuestRange(guest, at, length);
        }
        return guest.text(at, true, length, counted);
    };

    /** CreateDC's and CreateIC's names: NULL is none. @param {number} address */
    const ansiName = address=>((address >>> 0) === 0 ? ''
        : guest.cstr(wholeAddress(address), 32));
    /** @param {number} address */
    const wideName = address=>((address >>> 0) === 0 ? '' : wideText(wholeAddress(address), 32));

    /**
     * CreatePen and CreatePenIndirect: see CreatePen.
     *
     * @param {number} style @param {number} width @param {number} color
     */
    const cosmeticPen = (style, width, color)=>{
        const kind = style & PS_STYLE_MASK;
        if (kind === PS_NULL)
        {
            return stockObject(NULL_PEN);
        }
        return objects.create('pen', {
            style: kind > PS_INSIDEFRAME ? PS_SOLID : kind,
            width: Math.abs(width),
            color,
        });
    };

    /** SetICMProfileA/W: see the entry point. @param {number[]} args */
    const setIcmProfile = ([handle, file])=>{
        if ((file >>> 0) === 0)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (!dcOf(handle))
        {
            host.setLastError?.(ERROR_INVALID_HANDLE);
            return 0;
        }
        return 1;
    };

    /**
     * GetICMProfile in either width: the display's profile, the sRGB one
     * every Windows installs. The size is in characters with the terminator;
     * one too small, or no buffer, is ERROR_INSUFFICIENT_BUFFER with the size
     * needed written back (Wine's icm.c test_GetICMProfileA).
     *
     * @param {number[]} args @param {boolean} wide
     */
    const icmProfile = ([handle, sizeAt, out], wide)=>{
        if (!dcOf(handle) || (sizeAt >>> 0) === 0)
        {
            return 0;
        }
        const name = 'C:\\WINDOWS\\system32\\spool\\drivers\\color\\sRGB Color Space Profile.icm';
        const needed = name.length + 1;
        const room = guest.u32(sizeAt >>> 0);
        if ((out >>> 0) === 0 || room < needed)
        {
            guest.set32s(sizeAt >>> 0, [needed]);
            host.setLastError?.(ERROR_INSUFFICIENT_BUFFER);
            return 0;
        }
        const bytes = wide ? new Uint8Array(needed * 2) : new Uint8Array(needed);
        for (let at = 0; at < name.length; at++)
        {
            if (wide)
            {
                bytes[at * 2] = name.charCodeAt(at);
            }
            else
            {
                bytes[at] = name.charCodeAt(at);
            }
        }
        guest.setBytes(wholeAddress(out), bytes);
        guest.set32s(sizeAt >>> 0, [needed]);
        return 1;
    };

    /**
     * One record per character of a range, each made from that character's
     * advance in the context's font: GetCharWidth's INTs and
     * GetCharABCWidths' ABCs alike.
     *
     * @param {number} handle @param {number} first @param {number} last
     * @param {number} out @param {number} stride
     * @param {(width: number) => number[]} record
     * @param {number} mask  What of a code is a character: a byte for the A
     *        spellings, the character it is in the ANSI page, and a code unit
     *        for the W ones.
     */
    const writeWidths = (handle, first, last, out, stride, record, mask)=>{
        const dc = dcOf(handle);
        if (!dc || (out >>> 0) === 0 || last < first)
        {
            return 0;
        }
        // A character code past what the font's encoding can name is
        // refused, not measured: a byte for a single-byte character set, a
        // lead and a trail byte for a double-byte one, a code unit for the W
        // spellings (Wine's test_GetCharABCWidths, range by range).
        const widest = mask === 0xff && !DBCS_CHARSETS.has(currentFont(dc).charSet & 0xff)
            ? 0xff : 0xffff;
        if (last > widest)
        {
            return 0;
        }
        if (host.canWrite && !host.canWrite(out >>> 0, (last - first + 1) * stride))
        {
            host.setLastError?.(ERROR_NOACCESS);
            return 0;
        }
        for (let code = first; code <= last; code++)
        {
            const character = mask === 0xff
                ? decodeAnsi(Uint8Array.of(code & mask)) : String.fromCharCode(code & mask);
            guest.set32s((out >>> 0) + (code - first) * stride,
                record(widthOf(dc, character)));
        }
        return 1;
    };

    /** GetCharacterPlacement in either width. @param {number[]} args @param {boolean} wide */
    const characterPlacement = ([handle, string, count, maxExtent, results, flags], wide)=>{
        const dc = dcOf(handle);
        if (!dc || (count | 0) <= 0 || (string >>> 0) === 0)
        {
            return 0;
        }
        const text = wide ? wideText(wholeAddress(string), count | 0, true)
            : guest.text(wholeAddress(string), false, count | 0, true);
        const advances = Array.from(text, character=>widthOf(dc, character));
        const width = advances.reduce((sum, advance)=>sum + advance, 0);
        if ((results >>> 0) !== 0)
        {
            const [, outString, order, dx, caret, kind, glyphs, room] =
                Array.from({ length: 8 }, (_, index)=>guest.u32((results >>> 0) + index * 4));
            const placed = Math.min(text.length, room >>> 0 || text.length);
            /** @param {number} at @param {number[]} values @param {number} size */
            const put = (at, values, size)=>{
                if (at === 0)
                {
                    return;
                }
                const bytes = new Uint8Array(values.length * size);
                const view = new DataView(bytes.buffer);
                values.forEach((value, index)=>{
                    if (size === 4)
                    {
                        view.setInt32(index * 4, value, true);
                    }
                    else if (size === 2)
                    {
                        view.setUint16(index * 2, value, true);
                    }
                    else
                    {
                        view.setUint8(index, value);
                    }
                });
                guest.setBytes(at, bytes);
            };
            const codes = Array.from(text, character=>character.charCodeAt(0)).slice(0, placed);
            put(outString, codes, wide ? 2 : 1);
            put(order, codes.map((_, index)=>index), 4);
            put(dx, advances.slice(0, placed), 4);
            put(caret, advances.slice(0, placed)
                .map((_, index)=>advances.slice(0, index).reduce((sum, a)=>sum + a, 0)), 4);
            put(kind, codes.map(()=>0), 1);
            put(glyphs, codes, 2);
            let fit = placed;
            if ((flags & GCP_MAXEXTENT) !== 0)
            {
                let sum = 0;
                fit = advances.findIndex(advance=>(sum += advance) > (maxExtent | 0));
                fit = fit < 0 ? placed : fit;
            }
            guest.set32s((results >>> 0) + 28, [placed, fit]);
        }
        return (width & 0xffff | currentMetrics(dc).height << 16) >>> 0;
    };

    /** @param {number} handle @param {string} api */
    const noOutlineMetrics = (handle, api)=>{
        if (dcOf(handle))
        {
            host.divergence?.(api, 'no font here is an outline font; no outline metrics');
        }
        return 0;
    };

    /**
     * GetTextExtentExPoint in its three forms.
     *
     * @param {number[]} args @param {(string: number, count: number) => string} read
     */
    const textExtentEx = ([handle, string, count, maxExtent, fit, dx, size], read)=>{
        const dc = dcOf(handle);
        if (!dc || (count | 0) < 0 || ((string >>> 0) === 0 && (count | 0) !== 0))
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const text = (count | 0) === 0 ? '' : read(wholeAddress(string), count | 0);
        const extents = Array.from(text, (_, index)=>extentOf(dc, text.slice(0, index + 1)));
        if ((fit >>> 0) !== 0)
        {
            const limit = maxExtent | 0;
            guest.set32s(fit >>> 0, [extents.filter(extent=>extent <= limit).length]);
        }
        if ((dx >>> 0) !== 0 && extents.length > 0)
        {
            guest.set32s(dx >>> 0, extents);
        }
        if ((size >>> 0) !== 0)
        {
            writeSize(guest, size, { cx: extents.at(-1) ?? 0, cy: currentMetrics(dc).height });
        }
        return 1;
    };

    /**
     * The glyph-index form of the width calls.
     *
     * @param {number[]} args @param {number} stride
     * @param {(width: number) => number[]} record
     */
    const glyphWidths = ([handle, first, count, glyphs, out], stride, record)=>{
        const dc = dcOf(handle);
        if (!dc || (out >>> 0) === 0)
        {
            return 0;
        }
        // A copy: the widths are written while the glyphs are read, and may overlap them.
        const list = (glyphs >>> 0) === 0 ? null : guest.snapshot(wholeAddress(glyphs),
            (count >>> 0) * 2);
        for (let index = 0; index < (count >>> 0); index++)
        {
            const glyph = list ? list[index * 2] | list[index * 2 + 1] << 8 : (first >>> 0) + index;
            guest.set32s((out >>> 0) + index * stride,
                record(widthOf(dc, String.fromCharCode(glyph))));
        }
        return 1;
    };

    /**
     * The extents a mapping mode fixes, or null for MM_ANISOTROPIC, which
     * keeps whatever the DC had.
     *
     * @param {number} mode
     * @returns {{ windowExt: { cx: number, cy: number },
     *             viewportExt: { cx: number, cy: number } } | null}
     */
    const extentsOf = mode=>{
        if (mode === MM_TEXT)
        {
            return { windowExt: { cx: 1, cy: 1 }, viewportExt: { cx: 1, cy: 1 } };
        }
        const units = UNITS_PER_INCH.get(mode === MM_ISOTROPIC ? MM_LOMETRIC : mode);
        return units === undefined
            ? null
            : { windowExt: { cx: units, cy: units },
                viewportExt: { cx: LOGICAL_DPI, cy: -LOGICAL_DPI } };
    };

    /**
     * One coordinate through the window-to-viewport mapping, either way,
     * rounded to the nearest device unit as GDI rounds it.
     *
     * @param {number} value @param {number} from @param {number} to
     * @param {number} fromExt @param {number} toExt
     */
    const mapped = (value, from, to, fromExt, toExt)=>(fromExt === 0
        ? to
        : Math.round((value - from) * toExt / fromExt) + to);

    /**
     * A logical point as the device sees it, or a device point as the
     * program's logical space names it: what LPtoDP and DPtoLP answer.
     *
     * @param {any} dc @param {{ x: number, y: number }} given
     * @param {boolean} toDevice
     * @param {{ x: number, y: number }} [result]  May also be the input point.
     */
    const transform = (dc, given, toDevice, result = { x: 0, y: 0 })=>{
        const world = dc.world ?? null;
        // The world transform comes before the page's on the way to the
        // device, and is undone after it on the way back.
        const px = world && toDevice
            ? Math.round(world[0] * given.x + world[2] * given.y + world[4]) : given.x;
        const py = world && toDevice
            ? Math.round(world[1] * given.x + world[3] * given.y + world[5]) : given.y;
        const from = toDevice ? dc.windowOrg : dc.viewportOrg;
        const to = toDevice ? dc.viewportOrg : dc.windowOrg;
        const fromExt = toDevice ? dc.windowExt : dc.viewportExt;
        const toExt = toDevice ? dc.viewportExt : dc.windowExt;
        const edge = (dc.layout & LAYOUT_RTL) !== 0 ? surfaceOf(dc).width - 1 : null;
        const x = edge !== null && !toDevice ? edge - px : px;
        result.x = mapped(x, from.x, to.x, fromExt.cx, toExt.cx);
        result.y = mapped(py, from.y, to.y, fromExt.cy, toExt.cy);
        if (edge !== null && toDevice)
        {
            result.x = edge - result.x;
        }
        if (world && !toDevice)
        {
            const [m11, m12, m21, m22, dx, dy] = world;
            const det = m11 * m22 - m12 * m21;
            const x0 = result.x - dx;
            const y0 = result.y - dy;
            result.x = Math.round((m22 * x0 - m21 * y0) / det);
            result.y = Math.round((m11 * y0 - m12 * x0) / det);
        }
        return result;
    };

    /** @param {number} address @returns {number[]} an XFORM's six floats */
    const readXform = address=>guest.f32s(address, 6, /** @type {number[]} */ ([]));

    /** @param {number} address @param {readonly number[]} xform */
    const writeXform = (address, xform)=>{
        const bytes = new Uint8Array(24);
        const view = new DataView(bytes.buffer);
        xform.forEach((value, index)=>view.setFloat32(index * 4, value, true));
        guest.setBytes(address, bytes);
    };

    /**
     * a then b, as XFORMs compose: a point goes through a first.
     *
     * @param {readonly number[]} a @param {readonly number[]} b
     */
    const compose = (a, b)=>[
        a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
    ];

    /**
     * Keeps a DC's world transform, none for the identity; one the drawing
     * layer does not apply is reported.
     *
     * @param {any} dc @param {readonly number[]} xform
     */
    const setWorld = (dc, xform)=>{
        const identity = xform.every((value, index)=>value === IDENTITY_XFORM[index]);
        dc.world = identity ? null : xform;
        if (!identity)
        {
            host.divergence?.('SetWorldTransform',
                'the transform maps coordinates but drawing does not apply it');
        }
    };

    /**
     * LPtoDP and DPtoLP: every point of the array converted in place.
     *
     * @param {number[]} args @param {boolean} toDevice
     */
    const convertPoints = ([handle, points, count], toDevice)=>{
        const dc = dcOf(handle);
        const address = wholeAddress(points);
        if (!dc || address === 0 || (count | 0) < 0)
        {
            return 0;
        }
        // Validate the entire input before changing the first point. Each
        // point is then read in full before either coordinate is replaced.
        const length = (count | 0) * 8;
        verifyGuestRange(guest, address, length);
        verifyGuestRange(guest, address, length, 'write');
        const point = { x: 0, y: 0 };
        for (let at = 0; at < length; at += 8)
        {
            point.x = guest.i32(address + at);
            point.y = guest.i32(address + at + 4);
            transform(dc, point, toDevice, point);
            guest.set32(address + at, point.x);
            guest.set32(address + at + 4, point.y);
        }
        return 1;
    };

    /**
     * The estimated metrics of a font. See the ratios above for what "estimated"
     * means here.
     *
     * @param {import('./structs.js').LogFontFields} font
     * @returns {import('./structs.js').TextMetricFields}
     */
    const metricsOf = font=>{
        let metrics = metricsCache.get(font);
        if (metrics === undefined)
        {
            metrics = Object.freeze(measureFont(font));
            metricsCache.set(font, metrics);
        }
        return metrics;
    };
    /**
     * Each font's metrics once: a font is one object while it lives, and its
     * metrics are asked for every string measured or drawn with it. Let go of
     * when a font file is added, whose face may now measure otherwise.
     *
     * @type {WeakMap<import('./structs.js').LogFontFields, import('./structs.js').TextMetricFields>}
     */
    let metricsCache = new WeakMap();

    /**
     * @param {import('./structs.js').LogFontFields} font
     * @returns {import('./structs.js').TextMetricFields}
     */
    const measureFont = font=>{
        const measured = host.graphics?.fontMetrics?.(font);
        // lfHeight is three different requests in one field: a cell height when
        // positive, a character height when negative, and "you choose" at zero.
        const requested = font.height | 0;
        const em = requested < 0
            ? -requested
            : (requested > 0
                ? Math.max(1, Math.round(requested / (1 + INTERNAL_LEADING_RATIO)))
                : DEFAULT_EM_HEIGHT);
        const leading = requested > 0
            ? requested - em
            : Math.round(em * INTERNAL_LEADING_RATIO);
        const height = em + leading;
        const descent = Math.round(em * DESCENT_RATIO);
        const width = font.width !== 0
            ? Math.abs(font.width | 0)
            : Math.max(1, Math.round(em * WIDTH_RATIO));
        return {
            height,
            ascent: height - descent,
            descent,
            internalLeading: leading,
            externalLeading: 0,
            aveCharWidth: width,
            maxCharWidth: width,
            weight: font.weight || FW_NORMAL,
            digitizedAspectX: LOGICAL_DPI,
            digitizedAspectY: LOGICAL_DPI,
            firstChar: FIRST_CHAR,
            lastChar: LAST_CHAR,
            defaultChar: DEFAULT_CHAR,
            breakChar: BREAK_CHAR,
            italic: font.italic ? 1 : 0,
            underlined: font.underline ? 1 : 0,
            struckOut: font.strikeOut ? 1 : 0,
            // The family nibble travels through unchanged; the pitch bits do not,
            // because there is only one pitch here and it is not the one the
            // constant is named after.
            pitchAndFamily: ((font.pitchAndFamily & 0xf0) & ~TMPF_FIXED_PITCH) | TMPF_VECTOR,
            charSet: font.charSet === DEFAULT_CHARSET ? ANSI_CHARSET : font.charSet,
            ...measured,
            ...windowsFields(font),
            ...rasterFields(font),
        };
    };

    /**
     * What a bitmap face's size measures, over everything else: the strike
     * it is realised at is Windows' own, drawn in the ANSI character set it
     * is installed in, and neither scaled (no TMPF_VECTOR) nor TrueType.
     *
     * @param {import('./structs.js').LogFontFields} font
     */
    const rasterFields = font=>{
        const raster = font.raster ?? rasterRealization(font);
        const face = faceNamed(font.faceName);
        if (!raster || !face)
        {
            return {};
        }
        const { strike, scaleX, scaleY } = raster;
        return { height: strike.height * scaleY, ascent: strike.ascent * scaleY,
            descent: strike.descent * scaleY, internalLeading: strike.internalLeading * scaleY,
            externalLeading: strike.externalLeading * scaleY,
            aveCharWidth: strike.aveCharWidth * scaleX, maxCharWidth: strike.maxCharWidth * scaleX,
            weight: raster.face.weight, defaultChar: raster.face.defaultChar, charSet: ANSI_CHARSET,
            pitchAndFamily: face.family | (face.pitch === FIXED_PITCH ? 0 : TMPF_FIXED_PITCH) };
    };

    /**
     * The measurements Windows gives a dialog face, over the engine's and the
     * estimate's: a substitute's proportions are not the window's to follow.
     *
     * @param {import('./structs.js').LogFontFields} font
     */
    const windowsFields = font=>{
        const known = windowsMetrics(font);
        if (!known)
        {
            // An outline face whose cell is known measures as Windows scales it.
            return outlineCell(font, fontResources.cellOf) ?? {};
        }
        const { height, ascent, descent, internalLeading, aveCharWidth } = known;
        return { height, ascent, descent, internalLeading, aveCharWidth };
    };

    /** @param {any} dc @returns {import('./structs.js').LogFontFields} */
    const currentFont = dc=>{
        const attributes = objects.get(dc.font)?.attributes ?? NO_FONT;
        let drawn = drawnFonts.get(attributes);
        if (drawn === undefined)
        {
            drawn = asDrawn(attributes);
            drawnFonts.set(attributes, drawn);
        }
        return drawn;
    };
    /** A DC with no font of its own draws with the defaults. */
    const NO_FONT = logFont({});
    /**
     * Each font as it is drawn, once: one object for as long as the font
     * lives, which what is measured of it is kept by (`metricsOf`).
     *
     * @type {WeakMap<import('./structs.js').LogFontFields, import('./structs.js').LogFontFields>}
     */
    const drawnFonts = new WeakMap();
    /**
     * A font as it is drawn: a bitmap face at the size it is realised at, so
     * what is drawn and measured is that size whatever height was asked.
     *
     * @param {import('./structs.js').LogFontFields} font
     */
    const asDrawn = font=>{
        const raster = rasterRealization(font);
        if (!raster)
        {
            return font;
        }
        const { strike, scaleX, scaleY } = raster;
        // A height that already names the size it is realised at stays as
        // asked; any other becomes that size's cell.
        const exact = scaleY === 1 && (font.height === strike.height
            || font.height === strike.internalLeading - strike.height);
        return { ...font, raster, height: exact ? font.height : strike.height * scaleY,
            width: scaleX === scaleY ? 0 : strike.aveCharWidth * scaleX };
    };
    /** The instance id of the font a DC draws with: its handle, which is never zero. */
    const realizationOf = (/** @type {number} */ handle)=>{
        const dc = dcOf(handle);
        return dc && dc.font ? dc.font >>> 0 : 0;
    };
    const isRealization = (/** @type {number} */ instance)=>
        (instance >>> 0) !== 0 && objects.get(instance >>> 0)?.type === 'font';
    const u32Bytes = (/** @type {number[]} */ values)=>
        new Uint8Array(Uint32Array.from(values, value=>value >>> 0).buffer);


    /** @param {any} dc @returns {import('./structs.js').TextMetricFields} */
    const currentMetrics = dc=>metricsOf(currentFont(dc));

    /** The font files the program added, drawn and enumerated with the system's faces. */
    const fontResources = createFontResources({
        withHeldFile: host.withHeldFile, fullPath: host.fullPath,
        addFont: host.graphics?.addFont
            && ((family, bytes)=>{
                // Once the face has loaded: what was measured before was a stand-in's.
                const added = host.graphics?.addFont?.(family, bytes) ?? false;
                Promise.resolve(added).finally(()=>{
                    metricsCache = new WeakMap();
                    advanceTables = new WeakMap();
                });
                return added;
            }),
    });
    /**
     * A face by name: the system's, or a family a font file added.
     *
     * @param {string} name
     * @returns {import('./faces.js').Face | null}
     */
    const knownFace = name=>{
        const system = faceNamed(name);
        if (system || name === '')
        {
            return system;
        }
        const wanted = name.toLowerCase();
        const family = fontResources.enumerable().find(added=>added.toLowerCase() === wanted);
        return family ? { name: family, family: 0, pitch: VARIABLE_PITCH } : null;
    };
    /**
     * A file name a font resource call is given, in its own width.
     *
     * @param {number} address @param {boolean} wide
     */
    const nameAt = (address, wide)=>{
        if ((address >>> 0) === 0)
        {
            return '';
        }
        if (!wide)
        {
            const text = guest.cstr(wholeAddress(address), MAX_PATH_CHARS);
            return decodeAnsi(Uint8Array.from(text, character=>character.charCodeAt(0)));
        }
        // A unit at a time: a name ends wherever its NUL is, maybe at the
        // end of its page.
        let text = '';
        for (let at = 0; at < MAX_PATH_CHARS; at++)
        {
            const unit = guest.u16(wholeAddress(address) + at * 2);
            if (unit === 0)
            {
                break;
            }
            text += String.fromCharCode(unit);
        }
        return text;
    };

    /** The handles AddFontMemResourceEx gave out and RemoveFontMemResourceEx has not taken back. */
    const memoryFonts = new Set();
    let lastMemoryFont = 0;

    /** GetGlyphIndices in either width. @param {number[]} args @param {boolean} wide */
    const glyphIndices = ([handle, text, count, out, flags], wide)=>{
        const dc = dcOf(handle);
        const source = wholeAddress(text);
        const destination = wholeAddress(out);
        if (!dc || (count | 0) < 0 || source === 0 || destination === 0)
        {
            return GDI_ERROR;
        }
        host.divergence?.(wide ? 'GetGlyphIndicesW' : 'GetGlyphIndicesA',
            'a glyph index is the character code, not the index in the font');
        const { firstChar, lastChar, defaultChar } = currentMetrics(dc);
        const units = count | 0;
        const missing = (flags & GGI_MARK_NONEXISTING_GLYPHS) !== 0 ? 0xffff : defaultChar;
        const width = wide ? 2 : 1;
        transformGuestRecords(guest, source, destination, units, width, 2, (indices, first)=>{
            const at = source + first * width;
            const bytes = wide ? indices.length : indices.length / 2;
            guest.snapshot(at, bytes, indices);
            for (let i = indices.length - 2; i >= 0; i -= 2)
            {
                const code = wide ? indices[i] | indices[i + 1] << 8 : indices[i / 2];
                const value = code >= firstChar && code <= lastChar ? code : missing;
                indices[i] = value;
                indices[i + 1] = value >>> 8;
            }
        });
        return count | 0;
    };

    /** GetGlyphOutline in either width. @param {number[]} args @param {string} api */
    const glyphOutline = ([handle, char, format, metrics, size, buffer, matrix], api)=>{
        const dc = dcOf(handle);
        if (!dc || (matrix >>> 0) === 0 || (metrics >>> 0) === 0)
        {
            return GDI_ERROR;
        }
        // A bitmap face has no outline to measure or draw a glyph from.
        if (rasterFace(currentFont(dc).faceName))
        {
            return GDI_ERROR;
        }
        const kind = (format >>> 0) & ~(GGO_GLYPH_INDEX | GGO_UNHINTED);
        if (kind === GGO_BITMAP || GGO_GRAY_LEVELS.has(kind))
        {
            return glyphBitmap(dc, char & 0xffff, kind, metrics >>> 0, size >>> 0, buffer >>> 0,
                api);
        }
        if (kind !== GGO_METRICS)
        {
            host.divergence?.(api, 'the outline of a glyph is not made; only metrics and bitmaps');
            return GDI_ERROR;
        }
        const width = widthOf(dc, String.fromCharCode(char & 0xffff));
        const { ascent } = currentMetrics(dc);
        const bytes = new Uint8Array(GLYPHMETRICS_SIZE);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, Math.max(1, width), true);
        view.setUint32(4, Math.max(1, ascent), true);
        view.setInt32(8, 0, true);
        view.setInt32(12, ascent, true);
        view.setInt16(16, width, true);
        view.setInt16(18, 0, true);
        guest.setBytes(wholeAddress(metrics), bytes);
        return 1;
    };

    /**
     * A glyph's bitmap, as GetGlyphOutline makes it: the black box, rows
     * padded to a DWORD, one bit a pixel high bit first for GGO_BITMAP and a
     * byte a pixel from 0 to the format's levels for the gray ones; the origin
     * is the box's top left against the pen on the baseline. Asked with no
     * buffer, it is the size a buffer needs. A glyph with no ink -- a space --
     * needs none, and its box is one pixel, as Windows says it.
     *
     * @param {any} dc @param {number} code @param {number} kind
     * @param {number} metrics @param {number} size @param {number} buffer @param {string} api
     */
    const glyphBitmap = (dc, code, kind, metrics, size, buffer, api)=>{
        const font = currentFont(dc);
        // The engine places a glyph against the top of its own cell.
        const ascent = host.graphics?.fontMetrics?.(font)?.ascent ?? currentMetrics(dc).ascent;
        const answer = host.graphics?.glyph?.(code, font, glyph=>glyphBits(glyph, ascent, kind,
            metrics, size, buffer)) ?? null;
        if (answer === null)
        {
            host.divergence?.(api, 'no font engine to draw a glyph with');
            return GDI_ERROR;
        }
        return answer;
    };

    /**
     * `glyphBitmap`'s answer from the glyph, read where the engine keeps it.
     *
     * @param {import('./drawing.js').GlyphRead} glyph @param {number} ascent
     * @param {number} kind @param {number} metrics @param {number} size @param {number} buffer
     */
    const glyphBits = (glyph, ascent, kind, metrics, size, buffer)=>{
        const empty = glyph.width === 0 || glyph.height === 0;
        const pitch = kind === GGO_BITMAP ? ((glyph.width + 31) >> 5) * 4 : (glyph.width + 3) & ~3;
        const needed = empty ? 0 : pitch * glyph.height;
        const fields = new Uint8Array(GLYPHMETRICS_SIZE);
        const view = new DataView(fields.buffer);
        view.setUint32(0, empty ? 1 : glyph.width, true);
        view.setUint32(4, empty ? 1 : glyph.height, true);
        view.setInt32(8, glyph.left, true);
        view.setInt32(12, ascent - glyph.top, true);
        view.setInt16(16, glyph.advance, true);
        view.setInt16(18, 0, true);
        guest.setBytes(metrics, fields);
        if (buffer === 0 || size === 0)
        {
            return needed;
        }
        if (size < needed)
        {
            return GDI_ERROR;
        }
        const bits = new Uint8Array(needed);
        const levels = GGO_GRAY_LEVELS.get(kind) ?? 1;
        for (let y = 0; y < (empty ? 0 : glyph.height); y++)
        {
            for (let x = 0; x < glyph.width; x++)
            {
                const covered = glyph.bytes[glyph.offset + y * glyph.width + x];
                if (kind === GGO_BITMAP)
                {
                    bits[y * pitch + (x >> 3)] |= covered >= 128 ? 0x80 >> (x & 7) : 0;
                }
                else
                {
                    bits[y * pitch + x] = Math.round(covered * levels / 255);
                }
            }
        }
        guest.setBytes(buffer, bits);
        return needed;
    };

    /**
     * The face a context's font is drawn in, as GetTextFace names it: the one
     * asked for when there is a face of that name, a substitute's included,
     * and otherwise the face its family stands in with.
     *
     * @param {any} dc @returns {string}
     */
    const currentFace = dc=>{
        const font = currentFont(dc);
        const named = font.faceName === '' ? null : knownFace(font.faceName);
        if (named)
        {
            return named.name;
        }
        if ((font.pitchAndFamily & 0xf0) === FF_ROMAN)
        {
            return 'Times New Roman';
        }
        const fixed = (font.pitchAndFamily & 3) === FIXED_PITCH;
        return fixed || (font.pitchAndFamily & 0xf0) === FF_MODERN ? 'Courier New' : 'Arial';
    };

    /**
     * How wide a string is in a context's font: what the engine draws, or
     * without one Windows' advances where they are known and the estimate's
     * fixed pitch where they are not.
     *
     * @param {any} dc @param {string} text
     * @returns {number}
     */
    const widthOf = (dc, text)=>{
        const font = currentFont(dc);
        const engine = host.graphics?.textWidth?.(font, text);
        if (engine !== undefined && engine !== null)
        {
            return engine;
        }
        // Laid out a character at a time (an edit control wraps by them):
        // summed in place over the font's table, made once.
        const table = advancesOf(font);
        let width = 0;
        for (let i = 0; i < text.length; i++)
        {
            const code = text.charCodeAt(i);
            width += code >= 0x20 && code <= 0xff ? table[code - 0x20] : table[ADVANCE_ELSE];
        }
        return width;
    };
    /** Where an advance table keeps the width of a character past 0xFF. */
    const ADVANCE_ELSE = 0xe0;
    /**
     * Each font's advances, 0x20 to 0xFF and one for every other character,
     * without an engine to measure: a bitmap face's own scaled across, else
     * Windows' for the face, else its pitch.
     *
     * @type {WeakMap<import('./structs.js').LogFontFields, Float64Array>}
     */
    let advanceTables = new WeakMap();
    /** @param {import('./structs.js').LogFontFields} font */
    const advancesOf = font=>{
        let table = advanceTables.get(font);
        if (table !== undefined)
        {
            return table;
        }
        table = new Float64Array(ADVANCE_ELSE + 1);
        const raster = font.raster;
        const own = raster?.advances;
        if (raster && own)
        {
            for (let code = 0x20; code <= 0xff; code++)
            {
                table[code - 0x20] = own[code - 0x20] * raster.scaleX;
            }
            table[ADVANCE_ELSE] = raster.strike.aveCharWidth * raster.scaleX;
        }
        else
        {
            const pitch = metricsOf(font).aveCharWidth;
            const windows = windowsMetrics(font)?.advances ?? scaledAdvances(font);
            for (let code = 0x20; code <= 0xff; code++)
            {
                table[code - 0x20] = windows ? windows[code - 0x20] : pitch;
            }
            table[ADVANCE_ELSE] = pitch;
        }
        advanceTables.set(font, table);
        return table;
    };

    /**
     * Each character's advance as text is laid out on this DC: its width in
     * the font, SetTextCharacterExtra's spacing added to every one, and
     * SetTextJustification's extra space shared among the break characters,
     * the remainder going one a break to the first of them. Null when
     * neither is set, the font's own advances standing.
     *
     * @param {any} dc @param {string} text
     * @returns {number[] | null}
     */
    const spacedAdvances = (dc, text)=>{
        const extra = dc.characterExtra | 0;
        const justify = dc.justification;
        const breaks = justify && (justify.count | 0) > 0 && (justify.extra | 0) !== 0;
        if (extra === 0 && !breaks)
        {
            return null;
        }
        const each = breaks ? Math.trunc((justify.extra | 0) / (justify.count | 0)) : 0;
        let left = breaks ? (justify.extra | 0) - each * (justify.count | 0) : 0;
        return Array.from(text, character=>{
            let advance = widthOf(dc, character) + extra;
            if (breaks && character.charCodeAt(0) === BREAK_CHAR)
            {
                advance += each + Math.sign(left);
                left -= Math.sign(left);
            }
            return advance;
        });
    };

    /**
     * How wide a string is as TextOut would lay it on this DC, spacing and
     * justification included: what GetTextExtentPoint32 answers.
     *
     * @param {any} dc @param {string} text
     */
    const extentOf = (dc, text)=>{
        const spaced = spacedAdvances(dc, text);
        return spaced ? spaced.reduce((sum, advance)=>sum + advance, 0) : widthOf(dc, text);
    };

    /**
     * The average width of a DC's font as dialog units are measured by it -
     * the extent of the 52 Latin letters, halved and rounded up over 26.
     *
     * @param {any} dc
     */
    const averageWidthOf = dc=>{
        const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
        return Math.floor((Math.floor(extentOf(dc, letters) / 26) + 1) / 2);
    };

    /**
     * @param {any} dc
     * @param {number} index
     * @returns {number}
     */
    const deviceCaps = (dc, index)=>{
        // A Windows metafile's DC (CreateMetaFile) has no device behind it:
        // it is a metafile and nothing else (Wine's dc.c test_device_caps).
        if (dc.metafile === 'metafile')
        {
            return (index | 0) === TECHNOLOGY ? DT_METAFILE : 0;
        }
        // A memory context answers for the device it is compatible with, the
        // display, whatever bitmap is selected into it (Wine's dc.c
        // test_CreateCompatibleDC compares one over a 1-bit 10x10 bitmap with
        // the screen's, capability by capability).
        const surface = surfaceOf(dc.kind === 'memory' ? { kind: 'display' } : dc);
        const depth = surface.bitCount;
        switch (index | 0){
            case DRIVERVERSION:
                return 0;
            case TECHNOLOGY:
                return DT_RASDISPLAY;
            case HORZSIZE:
                return Math.round((surface.width * MM_PER_INCH) / LOGICAL_DPI);
            case VERTSIZE:
                return Math.round((surface.height * MM_PER_INCH) / LOGICAL_DPI);
            case HORZRES:
                return surface.width;
            case VERTRES:
                return surface.height;
            case BITSPIXEL:
                return depth;
            case PLANES:
                return 1;
            case NUMCOLORS:
                // Documented as -1 for a device with more colours than a palette
                // can hold, which is every device deeper than 8 bits.
                return depth > PALETTE_DEPTH ? -1 : 1 << depth;
            case RASTERCAPS:
                return DISPLAY_RASTER_CAPS;
            case CURVECAPS:
                return ALL_CURVE_CAPS;
            case LINECAPS:
                return ALL_LINE_CAPS;
            case POLYGONALCAPS:
                return ALL_POLYGONAL_CAPS;
            case LOGPIXELSX:
            case LOGPIXELSY:
                return LOGICAL_DPI;
            case SIZEPALETTE:
                return depth === PALETTE_DEPTH ? 1 << depth : 0;
            case COLORRES:
                return depth;
            case COLORMGMTCAPS:
                return host.graphics?.appliesGamma?.() ? CM_GAMMA_RAMP : 0;
            default:
                // An index with no answer reads as zero rather than as a
                // plausible number from a neighbouring capability.
                return 0;
        }
    };

    /**
     * How many bytes a DIB of this format occupies. Rows are padded to a DWORD,
     * which is the difference between a DIB loop that works at every width and
     * one that shears the image at some of them.
     *
     * @param {number} width
     * @param {number} height
     * @param {number} bitCount
     */
    const dibSize = (width, height, bitCount)=>
        Math.floor(((width * bitCount) + 31) / 32) * 4 * Math.abs(height);

    /**
     * `length` bytes, zeros, an object keeps for its life, in the run's cache; null where
     * the cache has no room, which the caller answers as the failure it is.
     *
     * @param {string} name @param {number} length
     */
    const heldBytes = (name, length)=>{
        try
        {
            return host.hold(name, length);
        }
        catch (e){
            if (/** @type {any} */ (e)?.name === 'NoRoom')
            {
                return null;
            }
            throw e;
        }
    };

    /**
     * A device-dependent bitmap's attributes, its bits among them: rows
     * top-down and WORD-padded, the layout CreateBitmap's lpBits and
     * GetBitmapBits' buffer are in, zeroed. Windows keeps these bits where
     * the program has no address for them -- GetObject's bmBits is NULL --
     * so they are memory of their own here too, not the guest's: a buffer
     * the program passed in is copied and is the program's to reuse. They
     * are held in the run's cache (`hold`) until DeleteObject frees them.
     *
     * The handle takes the hold only once the initial pixels are ready.
     * @param {number} width @param {number} height @param {number} bitCount
     * @param {number} [planes] @param {number | Uint8Array} [source] @param {boolean} [isStock]
     */
    const deviceBitmap = (width, height, bitCount, planes = 1, source = 0, isStock = false)=>{
        const held = heldBytes('gdi bitmap', ddbStride(width, bitCount) * height);
        if (!held)
        {
            return 0;
        }
        let bitmap = 0;
        try
        {
            const pixels = held.bytes;
            if (typeof source !== 'number')
            {
                pixels.set(source.length > pixels.length ? source.subarray(0, pixels.length)
                    : source);
            }
            else if (source)
            {
                guest.snapshot(source, pixels.length, pixels);
            }
            const shape = { width, height, planes, bitCount, bits: 0, section: 0,
                pixels, free: held.release };
            bitmap = isStock ? objects.defineStock('bitmap', shape)
                : objects.create('bitmap', shape);
            return bitmap;
        }
        finally
        {
            if (!bitmap)
            {
                held.release();
            }
        }
    };

    /** @type {number} */
    let stockBitmap = 0;
    /** D3DKMTQueryAdapterInfo's refusal, said once. */
    let kmtInfoSaid = false;
    /** D3DKMTEscape's refusal, said once. */
    let kmtEscapeSaid = false;
    /**
     * The 1-by-1 monochrome bitmap: what CreateBitmap and CreateCompatibleBitmap
     * answer for a zero width or height, and what every memory DC has selected
     * before the program selects anything -- one stock object, the same handle
     * for all of them (Wine's test_CreateBitmap).
     */
    const defaultBitmap = ()=>{
        stockBitmap ||= deviceBitmap(1, 1, 1, 1, 0, true);
        return stockBitmap;
    };

    /**
     * A bitmap's bits as GetBitmapBits and SetBitmapBits exchange them, or
     * null for a handle that is not a bitmap with bits.
     *
     * @param {number} handle
     * @returns {{ size: number,
     *             readInto: (address: number, length: number) => void,
     *             writeFrom: (address: number, length: number) => void } | null}
     */
    const bitsOf = handle=>{
        const record = objects.get(handle);
        const attributes = record?.type === 'bitmap' ? record.attributes : null;
        if (!attributes)
        {
            return null;
        }
        const stride = ddbStride(attributes.width, attributes.bitCount);
        const size = stride * attributes.height;
        if (attributes.pixels)
        {
            const pixels = /** @type {Uint8Array} */ (attributes.pixels);
            return { size,
                readInto: (address, length)=>guest.setBytes(address, pixels.subarray(0, length)),
                writeFrom: (address, length)=>guest.snapshot(address, length, pixels) };
        }
        if ((attributes.section >>> 0) === 0)
        {
            return null;
        }
        const pitch = dibStride(attributes.width, attributes.bitCount);
        /** @param {number} y */
        const rowAt = y=>attributes.section + pitch
            * (attributes.topDown ? y : attributes.height - 1 - y);
        return {
            size,
            // Row by row between the section and the program's bytes, guest to
            // guest; a source over the section itself is read first whole, as the
            // rows written would overwrite rows still to be read.
            readInto(address, length){
                for (let y = 0; y * stride < length; y++)
                {
                    guest.copy(address + y * stride, rowAt(y),
                        Math.min(stride, length - y * stride));
                }
            },
            writeFrom(address, length){
                const first = rowAt(attributes.topDown ? 0 : attributes.height - 1);
                const apart = address + length <= first
                    || first + pitch * attributes.height <= address;
                const from = apart ? null : guest.snapshot(address, length);
                for (let y = 0; y * stride < length; y++)
                {
                    const n = Math.min(stride, length - y * stride);
                    if (from)
                    {
                        guest.setBytes(rowAt(y), from.subarray(y * stride, y * stride + n));
                    }
                    else
                    {
                        guest.copy(rowAt(y), address + y * stride, n);
                    }
                }
            },
        };
    };

    /**
     * A brush outlives its bitmap and paints it as it looked at creation. Read
     * the rows straight into the brush's own top-down, WORD-padded storage.
     *
     * @param {number} style @param {number} hatch
     * @param {number | Uint8Array} source  A DIB's address or a device bitmap's pixels.
     * @param {boolean} topDown
     * @param {{ width: number, height: number, bitCount: number, dib: boolean,
     *           palette?: number[], indices?: number[], format?: any, compression?: number,
     *           bitfields?: number[], pixels?: Uint8Array }} pattern
     */
    const makePattern = (style, hatch, source, topDown, pattern)=>{
        const { width, height, bitCount } = pattern;
        const stride = ddbStride(width, bitCount);
        const held = heldBytes('gdi pattern', stride * height);
        if (!held)
        {
            return 0;
        }
        let brush = 0;
        try
        {
            const pixels = held.bytes;
            if (typeof source !== 'number')
            {
                pixels.set(source);
            }
            else
            {
                const pitch = dibStride(width, bitCount);
                if (topDown && pitch === stride)
                {
                    guest.snapshot(source, stride * height, pixels);
                }
                else
                {
                    for (let y = 0; y < height; y++)
                    {
                        const row = topDown ? y : height - 1 - y;
                        guest.snapshot(source + row * pitch, stride,
                            pixels.subarray(y * stride, (y + 1) * stride));
                    }
                }
            }
            pattern.pixels = pixels;
            brush = objects.create('brush', { style, color: 0, hatch,
                free: held.release, pattern });
            return brush;
        }
        finally
        {
            if (!brush)
            {
                held.release();
            }
        }
    };

    /** @param {number} handle */
    const patternBrush = handle=>{
        const record = objects.get(handle);
        const shape = record?.type === 'bitmap' ? record.attributes : null;
        if (!shape?.pixels && !shape?.section)
        {
            return 0;
        }
        return makePattern(BS_PATTERN, handle >>> 0, shape.pixels ?? shape.section,
            shape.topDown, {
                width: shape.width,
                height: shape.height,
                bitCount: shape.bitCount,
                dib: !!shape.section,
                palette: shape.palette ? [...shape.palette] : undefined,
                format: shape.format,
                compression: shape.compression,
                bitfields: shape.bitfields,
            });
    };

    /**
     * A pattern brush over a packed DIB -- header, masks, colour table and
     * rows in one block -- or zero for one that cannot be a pattern.
     *
     * The rows are copied now, as a bitmap's are. A DIB_RGB_COLORS table is
     * copied too, but a palette-relative one is kept as its indices: Windows
     * resolves them through the palette the DC has when the brush paints,
     * and again through the next one (Wine's test_palette_brush). LOGBRUSH
     * names the DIB it was made from and no colour.
     *
     * @param {number} packed @param {number} usage
     */
    const dibPatternBrush = (packed, usage)=>{
        if (packed === 0 || usage > DIB_PAL_INDICES)
        {
            return 0;
        }
        const header = readBitmapInfoHeader(guest, packed);
        const { width, bitCount, compression } = header;
        const height = Math.abs(header.height);
        const masked = compression === BI_BITFIELDS && (bitCount === 16 || bitCount === 32);
        if (!isDibHeaderSize(header.size) || !BIT_COUNTS.includes(bitCount)
            || (compression !== BI_RGB && !masked) || width <= 0 || height === 0)
        {
            return 0;
        }
        const indexed = bitCount <= 8;
        const size = colorTableSize(bitCount);
        const entries = !indexed ? header.clrUsed
            : usage === DIB_PAL_INDICES ? 0
                : Math.min(header.clrUsed || size, size);
        const table = packed + header.size
            + (masked && header.size === BITMAPINFOHEADER.SIZE ? 12 : 0);
        const entryBytes = colorEntryBytes(header);
        const bitsAt = table + entries * (usage === DIB_PAL_COLORS ? 2 : entryBytes);
        /** @type {number[] | undefined} */
        let indices;
        if (indexed && usage === DIB_PAL_COLORS)
        {
            indices = Array.from({ length: entries }, (_, index)=>guest.u16(table + index * 2));
        }
        else if (indexed && usage === DIB_PAL_INDICES)
        {
            indices = Array.from({ length: size }, (_, index)=>index);
        }
        const palette = indexed && !indices
            ? readColorTable(table, entries, DIB_RGB_COLORS, null, entryBytes, undefined, size)
            : undefined;
        return makePattern(BS_DIBPATTERN, packed, bitsAt, header.height < 0, {
            width,
            height,
            bitCount,
            dib: true,
            palette,
            indices,
            compression,
            bitfields: masked
                ? [0, 4, 8].map(at=>guest.u32(packed + BITMAPINFOHEADER.SIZE + at))
                : [0, 0, 0],
        });
    };

    /**
     * Runs `action` over a memory context of this layer's own with `bitmap`
     * in it, whether or not a program has the bitmap selected somewhere: a
     * bitmap read back or drawn for the window manager is not a selection,
     * and the rule that a bitmap is in one DC at a time is the program's.
     *
     * @template T
     * @param {number} bitmap @param {(hdc: number) => T} action
     * @returns {T}
     */
    const lend = (bitmap, action)=>{
        const dc = createContext(0, 'memory');
        objects.retain(bitmap);
        dc.bitmap = bitmap >>> 0;
        try
        {
            return action(dc.hdc);
        }
        finally
        {
            objects.release(dc.bitmap);
            dc.bitmap = 0;
            destroyContext(dc);
        }
    };

    const drawing = createDrawingFunctions({
        host, objects, dcOf, surfaceOf, currentMetrics, lend, spacedAdvances,
        toDevice: (dc, point)=>transform(dc, point, true),
        toLogical: (dc, point, result)=>transform(dc, point, false, result),
        readColorTable,
    });

    /**
     * Solid brushes by colour, for the window manager's own painting and for
     * GetSysColorBrush. Stock, because the handle is handed out again and
     * again and a program may not delete it.
     *
     * @type {Map<number, number>}
     */
    const solidBrushes = new Map();
    /** @param {number} color  A COLORREF. */
    const solidBrush = color=>{
        const key = wholeAddress(color);
        let handle = solidBrushes.get(key);
        if (handle === undefined)
        {
            handle = objects.defineStock('brush', { style: BS_SOLID, color: key, hatch: 0 });
            solidBrushes.set(key, handle);
        }
        return handle;
    };

    /**
     * A string into a fixed-size field of a structure being built, NUL-padded:
     * bytes for the A spellings, UTF-16 for the W ones.
     *
     * @param {Uint8Array} bytes @param {number} at @param {string} text @param {boolean} wide
     */
    const putText = (bytes, at, text, wide)=>{
        for (let index = 0; index < text.length; index++)
        {
            const code = text.charCodeAt(index);
            if (wide)
            {
                bytes[at + index * 2] = code & 0xff;
                bytes[at + index * 2 + 1] = code >>> 8;
            }
            else
            {
                bytes[at + index] = code & 0xff;
            }
        }
    };

    /**
     * EnumFontFamiliesExA and W: each face the LOGFONT asks for, handed to the
     * program's callback until it answers zero, and the last answer returned.
     *
     * No name lists every face once, substitutes aside; a name finds that face
     * whatever its case, a substitute under the name asked for with the face it
     * stands for as its full name (Wine's test_EnumFonts_subst). The engine
     * draws one character set, so DEFAULT_CHARSET and ANSI_CHARSET find the
     * faces and every other set none. Each is described as it would realise:
     * the LOGFONT's height, width and weight are the TEXTMETRIC's, which is
     * GetTextMetrics' own answer for it. Nothing enumerated answers 1, which
     * is how a program learns a face is not installed.
     *
     * @param {number[]} args @param {boolean} wide
     * @param {{ charSet: number, faceName: string } | null} [asked]  The request
     *     itself, for the older call that names a family instead of a LOGFONT.
     * @param {number | bigint} [lParam]  The program's own context, whole.
     */
    const enumerateFaces = ([hdc, logfont, proc], wide, asked, lParam)=>{
        if (!dcOf(hdc))
        {
            return 0;
        }
        const request = asked !== undefined ? asked : (logfont >>> 0) === 0 ? null
            : readLogFont(guest, logfont >>> 0, wide ? guest.W : guest.A);
        const charSet = request ? request.charSet : DEFAULT_CHARSET;
        const named = request && request.faceName !== '' ? knownFace(request.faceName) : null;
        const faces = charSet !== DEFAULT_CHARSET && charSet !== ANSI_CHARSET ? []
            : request && request.faceName !== '' ? (named ? [named] : [])
                : [...FACES.filter(face=>!face.substitute), ...fontResources.enumerable()
                    .filter(family=>!faceNamed(family))
                    .map(family=>/** @type {import('./faces.js').Face} */ (
                        { name: family, family: 0, pitch: VARIABLE_PITCH }))];
        const call = host.call;
        if (!call || (proc >>> 0) === 0 || faces.length === 0)
        {
            return 1;
        }
        // Read before the first await: after it the processor is whoever's
        // the scheduler chose.
        const thread = host.callerThread?.();
        const logSize = LOGFONT.sizeOf(4, wide ? 2 : 1);
        const unit = wide ? 2 : 1;
        const enumSize = logSize + (LF_FULLFACESIZE + 2 * LF_FACESIZE) * unit;
        const metricSize = wide ? NEWTEXTMETRICEXW_SIZE : NEWTEXTMETRICEXA_SIZE;
        const block = host.surfaces.allocate(enumSize + metricSize);
        return (async()=>{
            let answer = 1;
            try
            {
                // A bitmap face is told of once for each size it has.
                const sizes = faces.flatMap(face=>(rasterFace(face.name)?.strikes ?? [null])
                    .map(strike=>({ face, strike })));
                for (const { face, strike } of sizes)
                {
                    const font = logFont({ faceName: face.name, charSet: ANSI_CHARSET,
                        pitchAndFamily: face.family | face.pitch,
                        ...strike ? { height: strike.height } : {} });
                    const metrics = metricsOf(font);
                    const bytes = new Uint8Array(enumSize);
                    bytes.set(logFontBytes({ ...font, height: metrics.height,
                        width: metrics.aveCharWidth, weight: metrics.weight },
                    wide ? guest.W : guest.A));
                    putText(bytes, logSize, face.substitute ?? face.name, wide);
                    putText(bytes, logSize + LF_FULLFACESIZE * unit, 'Regular', wide);
                    putText(bytes, logSize + (LF_FULLFACESIZE + LF_FACESIZE) * unit, 'Western',
                        wide);
                    guest.setBytes(block, bytes);
                    guest.fill(block + enumSize, 0, metricSize);
                    writeTextMetrics(guest, block + enumSize, metrics, wide ? guest.W : guest.A);
                    answer = (await call(proc,
                        [block, block + enumSize, strike ? RASTER_FONTTYPE : ENUMERATED_FONTTYPE,
                            /** @type {number} */ (lParam)], thread)) | 0;
                    if (answer === 0)
                    {
                        break;
                    }
                }
            }
            finally
            {
                host.surfaces.free(block);
            }
            return answer;
        })();
    };

    /**
     * The metafiles: recorded on a DC CreateEnhMetaFile made, played through
     * this table's own entry points, converted. Built before the table and
     * reaching it only when called.
     */
    const metafiles = createMetafileFunctions({
        host, objects, dcOf, transform, heldBytes,
        /** @param {string} name @param {number[]} args */
        call: (name, args)=>aliased[/** @type {keyof typeof aliased} */ (name)].handler(args),
        reference: ()=>({
            device: { cx: screen.width, cy: screen.height },
            millimeters: { cx: Math.round(screen.width * MM_PER_INCH / LOGICAL_DPI),
                cy: Math.round(screen.height * MM_PER_INCH / LOGICAL_DPI) },
        }),
        stockIndexOf: handle=>{
            for (const [index, stocked] of stock)
            {
                if (stocked === handle)
                {
                    return index;
                }
            }
            return null;
        },
        textExtent: (dc, text)=>({ cx: extentOf(dc, text), cy: currentMetrics(dc).height }),
    });

    const table = {
        ...drawing.functions,
        ...metafiles.functions,

        GetDC: {
            sig: 'HDC GetDC(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>createContext(hwnd >>> 0, 'window').hdc,
        },

        /**
         * The difference from GetDC is the non-client area, which nothing models
         * yet: a window is its client area until there is a frame around it.
         */
        GetWindowDC: {
            sig: 'HDC GetWindowDC(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>createContext(hwnd >>> 0, 'window').hdc,
        },

        /**
         * A window's context goes back whichever window the call names: the
         * context knows its own (dce.c test_parameters). Anything else, and
         * one gone back already, is refused.
         */
        ReleaseDC: {
            sig: 'int ReleaseDC(HWND hWnd, HDC hDC)',
            /** @param {number[]} args */
            handler: ([, handle])=>{
                const dc = dcOf(handle);
                if (!dc || dc.kind !== 'window')
                {
                    return 0;
                }
                destroyContext(dc);
                return 1;
            },
        },

        /**
         * A DC on the display, owned by the caller rather than borrowed from
         * a window, so it goes back through DeleteDC. The display is the only
         * device there is: a printer or a named device has nothing behind it.
         */
        CreateDCA: {
            sig: 'HDC CreateDCA(LPCSTR pwszDriver, LPCSTR pwszDevice, LPCSTR pszPort, '
                + 'const DEVMODEA *pdm)',
            /** @param {number[]} args */
            handler: ([driver, device])=>(namesDisplay(ansiName(driver), ansiName(device))
                ? createContext(0, 'display').hdc : 0),
        },

        /** CreateDCA in wide text */
        CreateDCW: {
            sig: 'HDC CreateDCW(LPCWSTR, LPCWSTR, LPCWSTR, const DEVMODEW *)',
            /** @param {number[]} args */
            handler: ([driver, device])=>(namesDisplay(wideName(driver), wideName(device))
                ? createContext(0, 'display').hdc : 0),
        },

        /**
         * An information context: a DC a program asks about rather than draws
         * on, so the display's as CreateDCA makes it, and DeleteDC takes it back.
         */
        CreateICA: {
            sig: 'HDC CreateICA(LPCSTR pszDriver, LPCSTR pszDevice, LPCSTR pszPort, '
                + 'const DEVMODEA *pdm)',
            /** @param {number[]} args */
            handler: ([driver, device])=>(namesDisplay(ansiName(driver), ansiName(device))
                ? createContext(0, 'display').hdc : 0),
        },

        /** CreateICA in wide text */
        CreateICW: {
            sig: 'HDC CreateICW(LPCWSTR, LPCWSTR, LPCWSTR, const DEVMODEW *)',
            /** @param {number[]} args */
            handler: ([driver, device])=>(namesDisplay(wideName(driver), wideName(device))
                ? createContext(0, 'display').hdc : 0),
        },

        /**
         * A memory DC with a DIB section over pixels the program already has,
         * top-down at the pitch it names: pMemory, Format, Width, Height,
         * Pitch, hDeviceDc and pColorTable in, hDc and hBitmap out. The pixels
         * stay the program's: deleting the bitmap gives nothing back.
         */
        D3DKMTCreateDCFromMemory: {
            sig: 'NTSTATUS D3DKMTCreateDCFromMemory(D3DKMT_CREATEDCFROMMEMORY *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>{
                if (wholeAddress(desc) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const [memory, format, width, height, pitch, device, colors] =
                    [0, 4, 8, 12, 16, 20, 24].map(at=>guest.u32(wholeAddress(desc) + at));
                const layout = KMT_FORMATS.get(format);
                // The device DC the memory is to be compatible with is required.
                if (!layout || !dcOf(device) || memory === 0 || width === 0 || height === 0
                    || pitch < Math.ceil((width * layout.bitCount) / 8)
                    || (layout.bitCount <= 8 && colors === 0))
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const palette = layout.bitCount <= 8
                    ? Array.from({ length: 1 << layout.bitCount },
                        (_, index)=>paletteEntryToPixel(
                            guest.u32(wholeAddress(colors) + index * 4)))
                    : undefined;
                const bitmap = objects.create('bitmap', {
                    width, height, planes: 1, bitCount: layout.bitCount, topDown: true,
                    usage: 0, bits: memory, section: memory, pitch, borrowed: true, palette,
                    compression: layout.masks ? BI_BITFIELDS : BI_RGB,
                    bitfields: layout.masks ?? [0, 0, 0],
                    pelsPerMeter: [0, 0],
                });
                const dc = createContext(0, 'memory');
                select(dc, bitmap);
                guest.set32s(desc + 28, [dc.hdc, bitmap]);
                return 0;
            },
        },

        /**
         * DdQueryDisplaySettingsUniqueness
         *
         * A number that changes whenever the display's mode does: a caller
         * keeps it with what it made for the mode (WPF's renderer, its
         * surfaces) and makes them again when it moved. The mode is read at
         * each call, so a change through any path counts.
         */
        GdiEntry13: {
            sig: 'ULONG GdiEntry13(void)',
            handler: ()=>{
                const mode = `${screen.width}x${screen.height}x${screen.bitsPerPixel ?? 32}`;
                if (mode !== displayMode.seen)
                {
                    displayMode.seen = mode;
                    displayMode.uniqueness = (displayMode.uniqueness + 1) >>> 0;
                }
                return displayMode.uniqueness;
            },
        },

        /**
         * The one display adapter, by any device name: pDeviceName in,
         * hAdapter and AdapterLuid out. What a kernel-mode adapter answers
         * of itself is not kept here (D3DKMTQueryAdapterInfo).
         */
        D3DKMTOpenAdapterFromDeviceName: {
            sig: 'NTSTATUS D3DKMTOpenAdapterFromDeviceName(D3DKMT_OPENADAPTERFROMDEVICENAME *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>{
                if (wholeAddress(desc) === 0 || guest.u32(wholeAddress(desc)) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                guest.set32s(desc + 4, [KMT_ADAPTER, KMT_ADAPTER_LUID, 0]);
                return 0;
            },
        },

        /**
         * What the display driver's kernel half says of the adapter, which no
         * driver here has: STATUS_NOT_SUPPORTED, said once. A program asking
         * is told what a driver that keeps none of it tells.
         */
        D3DKMTQueryAdapterInfo: {
            sig: 'NTSTATUS D3DKMTQueryAdapterInfo(const D3DKMT_QUERYADAPTERINFO *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>{
                if (wholeAddress(desc) === 0 || guest.u32(wholeAddress(desc)) !== KMT_ADAPTER)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (!kmtInfoSaid)
                {
                    kmtInfoSaid = true;
                    host.divergence?.('D3DKMTQueryAdapterInfo', 'the adapter\'s kernel-mode'
                        + ' information is not kept here: STATUS_NOT_SUPPORTED');
                }
                return STATUS_NOT_SUPPORTED;
            },
        },

        /**
         * The adapter behind a display DC: hDc in, hAdapter, AdapterLuid and
         * VidPnSourceId out. A memory DC has no adapter behind it.
         */
        D3DKMTOpenAdapterFromHdc: {
            sig: 'NTSTATUS D3DKMTOpenAdapterFromHdc(D3DKMT_OPENADAPTERFROMHDC *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>{
                const dc = wholeAddress(desc) === 0 ? null : dcOf(guest.u32(wholeAddress(desc)));
                if (!dc || dc.kind === 'memory')
                {
                    return STATUS_INVALID_PARAMETER;
                }
                guest.set32s(desc + 4, [KMT_ADAPTER, KMT_ADAPTER_LUID, 0, 0]);
                return 0;
            },
        },

        /**
         * Private data for the display driver, which a driver reads by its
         * own rules: no driver here takes any, so every escape to the open
         * adapter is STATUS_NOT_SUPPORTED, said once -- what a program asking
         * another vendor's driver is told.
         */
        D3DKMTEscape: {
            sig: 'NTSTATUS D3DKMTEscape(const D3DKMT_ESCAPE *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>{
                if (wholeAddress(desc) === 0 || guest.u32(wholeAddress(desc)) !== KMT_ADAPTER)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                if (!kmtEscapeSaid)
                {
                    kmtEscapeSaid = true;
                    host.divergence?.('D3DKMTEscape', 'no display driver here takes private'
                        + ' escapes: STATUS_NOT_SUPPORTED');
                }
                return STATUS_NOT_SUPPORTED;
            },
        },

        D3DKMTCloseAdapter: {
            sig: 'NTSTATUS D3DKMTCloseAdapter(const D3DKMT_CLOSEADAPTER *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>(wholeAddress(desc) !== 0
                && guest.u32(wholeAddress(desc)) === KMT_ADAPTER ? 0 : STATUS_INVALID_PARAMETER),
        },

        D3DKMTDestroyDCFromMemory: {
            sig: 'NTSTATUS D3DKMTDestroyDCFromMemory(const D3DKMT_DESTROYDCFROMMEMORY *desc)',
            /** @param {number[]} args */
            handler: ([desc])=>{
                if (wholeAddress(desc) === 0)
                {
                    return STATUS_INVALID_PARAMETER;
                }
                const [hdc, bitmap] = [0, 4].map(at=>guest.u32(wholeAddress(desc) + at));
                const dc = dcOf(hdc);
                if (dc)
                {
                    destroyContext(dc);
                }
                objects.remove(bitmap);
                return 0;
            },
        },

        CreateCompatibleDC: {
            sig: 'HDC CreateCompatibleDC(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                // A null HDC means "compatible with the screen", which is what a
                // display DC is compatible with anyway.
                const source = (handle >>> 0) === 0 ? null : dcOf(handle);
                if ((handle >>> 0) !== 0 && !source)
                {
                    return 0;
                }
                // Documented exactly: a memory DC starts out one monochrome pixel
                // wide and one pixel high, so that it always has a surface.
                const dc = createContext(0, 'memory');
                select(dc, defaultBitmap());
                return dc.hdc;
            },
        },

        DeleteDC: {
            sig: 'BOOL DeleteDC(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                // A DC that came from GetDC goes back through ReleaseDC: it is
                // the window's, borrowed, and deleting it loses the loan.
                if (!dc || dc.kind === 'window')
                {
                    return 0;
                }
                destroyContext(dc);
                return 1;
            },
        },

        /**
         * A metafile in memory: a DC that accepts drawing over a memory DC's
         * surface and records it (`metafiles.js`), which CloseEnhMetaFile turns
         * into a metafile handle. lprc is the picture's frame in hundredths of
         * a millimetre, worked out from what is drawn when there is none, and
         * lpDesc the description the header carries. One on disk is refused,
         * and reported, rather than closed into a file that never gets
         * written.
         */
        CreateEnhMetaFileA: {
            sig: 'HDC CreateEnhMetaFileA(HDC hdcRef, LPCSTR lpFilename, const RECT *lprc, '
                + 'LPCSTR lpDesc)',
            /** @param {number[]} args */
            handler: ([reference, file, frame, description])=>createEnhMetaFile(reference, file,
                'CreateEnhMetaFileA', 'enhmetafile', { frame, description }),
        },
        CreateEnhMetaFileW: {
            sig: 'HDC CreateEnhMetaFileW(HDC hdcRef, LPCWSTR lpFilename, const RECT *lprc, '
                + 'LPCWSTR lpDesc)',
            /** @param {number[]} args */
            handler: ([reference, file, frame, description])=>createEnhMetaFile(reference, file,
                'CreateEnhMetaFileW', 'enhmetafile', { frame, description, wide: true }),
        },

        CloseEnhMetaFile: {
            sig: 'HENHMETAFILE CloseEnhMetaFile(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                if (dc?.metafile !== 'enhmetafile')
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const bits = metafiles.finishRecording(dc);
                destroyContext(dc);
                return objects.create('enhmetafile', { bits });
            },
        },

        /**
         * The Windows 3 metafile, made as the enhanced one is: in memory only,
         * closing empty.
         */
        CreateMetaFileA: {
            sig: 'HDC CreateMetaFileA(LPCSTR pszFile)',
            /** @param {number[]} args */
            handler: ([file])=>createEnhMetaFile(0, file, 'CreateMetaFileA', 'metafile'),
        },
        CreateMetaFileW: {
            sig: 'HDC CreateMetaFileW(LPCSTR pszFile)',
            /** @param {number[]} args */
            handler: ([file])=>createEnhMetaFile(0, file, 'CreateMetaFileW', 'metafile'),
        },

        CloseMetaFile: {
            sig: 'HMETAFILE CloseMetaFile(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                if (dc?.metafile !== 'metafile')
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                destroyContext(dc);
                return objects.create('metafile', { bits: metafiles.blankWmf() });
            },
        },

        DeleteMetaFile: {
            sig: 'BOOL DeleteMetaFile(HMETAFILE hmf)',
            /** @param {number[]} args */
            handler: ([handle])=>(objects.get(handle)?.type === 'metafile'
                && objects.remove(handle) ? 1 : 0),
        },

        DeleteEnhMetaFile: {
            sig: 'BOOL DeleteEnhMetaFile(HENHMETAFILE hmf)',
            /** @param {number[]} args */
            handler: ([handle])=>(objects.get(handle)?.type === 'enhmetafile'
                && objects.remove(handle) ? 1 : 0),
        },

        SaveDC: {
            sig: 'int SaveDC(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                const state = snapshot(dc);
                // The saved state points at the same objects the DC does, and a
                // restore will put them back -- so it holds its own reference and
                // they cannot be deleted in the meantime.
                forEachSelection(state, object=>objects.retain(object));
                dc.saved.push(state);
                return dc.saved.length;
            },
        },

        RestoreDC: {
            sig: 'BOOL RestoreDC(HDC hdc, int nSavedDC)',
            /** @param {number[]} args */
            handler: ([handle, saved])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                // A negative level counts back from the top, so -1 is the state
                // saved most recently; a positive one names an absolute level.
                const level = (saved | 0) < 0
                    ? dc.saved.length + (saved | 0) + 1
                    : (saved | 0);
                if (level < 1 || level > dc.saved.length)
                {
                    return 0;
                }
                // Everything saved after the level being restored is discarded,
                // which is what makes SaveDC/RestoreDC a stack rather than a set.
                while (dc.saved.length > level)
                {
                    const discarded = dc.saved.pop();
                    forEachSelection(discarded, object=>objects.release(object));
                }
                applyState(dc, dc.saved.pop());
                drawing.restoreClip(handle);
                drawing.restoreBrushOrigin(handle);
                return 1;
            },
        },

        GetStockObject: {
            sig: 'HGDIOBJ GetStockObject(int i)',
            /** @param {number[]} args */
            handler: ([index])=>stockObject(index | 0),
        },

        DeleteObject: {
            sig: 'BOOL DeleteObject(HGDIOBJ ho)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const record = objects.get(handle);
                // A section over the program's own memory leaves it to the program.
                const dib = record?.type === 'bitmap' && record.attributes.borrowed !== true
                    ? record.attributes.section ?? 0 : 0;
                if (!objects.remove(handle))
                {
                    return 0;
                }
                if (dib !== 0)
                {
                    host.surfaces.free(dib);
                }
                return 1;
            },
        },

        SelectObject: {
            sig: 'HGDIOBJ SelectObject(HDC hdc, HGDIOBJ h)',
            /** @param {number[]} args */
            handler: ([handle, object])=>{
                const dc = dcOf(handle);
                return dc ? select(dc, object) : 0;
            },
        },

        GetCurrentObject: {
            sig: 'HGDIOBJ GetCurrentObject(HDC hdc, UINT type)',
            /** @param {number[]} args */
            handler: ([handle, type])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                switch (type >>> 0){
                    // The selected pen whichever way it was made.
                    case OBJ_PEN:
                    case OBJ_EXTPEN:
                        return dc.pen;
                    case OBJ_BRUSH:
                        return dc.brush;
                    case OBJ_PAL:
                        return dc.palette;
                    case OBJ_FONT:
                        return dc.font;
                    case OBJ_BITMAP:
                        return dc.bitmap;
                    default:
                        return 0;
                }
            },
        },

        /**
         * A context is OBJ_MEMDC when it is a memory one and OBJ_DC otherwise;
         * a handle that is no GDI object is 0 with ERROR_INVALID_HANDLE.
         */
        GetObjectType: {
            sig: 'DWORD GetObjectType(HGDIOBJ h)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                if (dc)
                {
                    if (dc.metafile)
                    {
                        return dc.metafile === 'metafile' ? OBJ_METADC : OBJ_ENHMETADC;
                    }
                    return dc.kind === 'memory' ? OBJ_MEMDC : OBJ_DC;
                }
                const record = objects.get(handle);
                const type = OBJECT_TYPES[record?.type ?? ''];
                if (type === undefined)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                return record?.type === 'pen' && record.attributes.extended !== undefined
                    ? OBJ_EXTPEN : type;
            },
        },

        /**
         * A cosmetic pen, its fields as GetObject will give them back: the
         * width's magnitude, a style it does not know -- PS_USERSTYLE,
         * PS_ALTERNATE and the numbers past them -- as PS_SOLID, and PS_NULL
         * the stock NULL_PEN whatever came with it (Wine's pen.c test_logpen).
         */
        CreatePen: {
            sig: 'HPEN CreatePen(int iStyle, int cWidth, COLORREF color)',
            /** @param {number[]} args */
            handler: ([style, width, color])=>cosmeticPen(style >>> 0, width | 0, color >>> 0),
        },

        CreatePenIndirect: {
            sig: 'HPEN CreatePenIndirect(const LOGPEN *plpen)',
            /** @param {number[]} args */
            handler: ([logpen])=>{
                if (wholeAddress(logpen) === 0)
                {
                    return 0;
                }
                const fields = readLogPen(guest, logpen);
                return cosmeticPen(fields.style >>> 0, fields.width | 0, fields.color >>> 0);
            },
        },

        /**
         * A pen of a style and a brush, which GetObject answers as an
         * EXTLOGPEN. A cosmetic pen is one pixel wide and cannot be
         * PS_INSIDEFRAME; only PS_USERSTYLE takes a dash table, and it must
         * have one of at most sixteen entries. PS_NULL is the stock pen.
         */
        ExtCreatePen: {
            sig: 'HPEN ExtCreatePen(DWORD dwPenStyle, DWORD dwWidth, const LOGBRUSH *plbrush, '
                + 'DWORD dwStyleCount, const DWORD *lpStyle)',
            /** @param {number[]} args */
            handler: ([style, width, brush, count, dashes])=>{
                const kind = (style >>> 0) & PS_STYLE_MASK;
                const geometric = ((style >>> 0) & PS_TYPE_MASK) === PS_GEOMETRIC;
                const user = kind === PS_USERSTYLE;
                if (wholeAddress(brush) === 0 || kind > PS_ALTERNATE
                    || (!geometric && ((width >>> 0) !== 1 || kind === PS_INSIDEFRAME))
                    || (geometric && kind === PS_ALTERNATE)
                    || (user ? (count >>> 0) === 0 || (count >>> 0) > 16
                        || wholeAddress(dashes) === 0
                        : (count >>> 0) !== 0))
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if (kind === PS_NULL)
                {
                    return stockObject(NULL_PEN);
                }
                const [brushStyle, color, hatch] = [0, 4, 8]
                    .map(at=>guest.u32(wholeAddress(brush) + at));
                // A cosmetic pen is drawn in a colour, so its brush is solid;
                // a geometric one takes a solid, hatched, pattern or DIB
                // pattern brush, and a hollow one is no pen at all (Wine's
                // pen.c test_brush_pens). A pattern's colour is not the pen's.
                const pattern = [BS_PATTERN, BS_DIBPATTERN, BS_DIBPATTERNPT]
                    .includes(brushStyle >>> 0);
                if (geometric && (brushStyle >>> 0) === BS_NULL)
                {
                    return stockObject(NULL_PEN);
                }
                if (geometric ? !pattern && ![BS_SOLID, BS_HATCHED].includes(brushStyle >>> 0)
                    : (brushStyle >>> 0) !== BS_SOLID)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if (!geometric && (user || kind === PS_ALTERNATE))
                {
                    host.divergence?.('ExtCreatePen',
                        'a cosmetic pen of its own dashes draws whole lines');
                }
                // A pattern is copied into a brush of the pen's own: the bitmap may go.
                const ink = !geometric || !pattern ? 0
                    : (brushStyle >>> 0) === BS_PATTERN ? patternBrush(hatch)
                        : dibPatternBrush((brushStyle >>> 0) === BS_DIBPATTERN
                            ? host.lockGlobal?.(hatch) ?? hatch : wholeAddress(hatch), color >>> 0);
                return objects.create('pen', {
                    style: kind, width: width | 0, color: pattern ? 0 : color >>> 0,
                    extended: style >>> 0,
                    brushStyle: (brushStyle >>> 0) === BS_DIBPATTERN ? BS_DIBPATTERNPT
                        : brushStyle >>> 0,
                    hatch: hatch >>> 0,
                    ...ink ? { ink, free: ()=>objects.remove(ink) } : {},
                    entries: user ? Array.from({ length: count >>> 0 },
                        (_, index)=>guest.u32(wholeAddress(dashes) + index * 4)) : [],
                });
            },
        },

        CreateSolidBrush: {
            sig: 'HBRUSH CreateSolidBrush(COLORREF color)',
            /** @param {number[]} args */
            handler: ([color])=>objects.create('brush', {
                style: BS_SOLID, color: color >>> 0, hatch: 0,
            }),
        },

        CreateBrushIndirect: {
            sig: 'HBRUSH CreateBrushIndirect(const LOGBRUSH *plbrush)',
            /** @param {number[]} args */
            handler: ([logbrush])=>{
                const fields = readLogBrush(guest, logbrush);
                if (!BRUSH_STYLES.has(fields.style))
                {
                    return 0;
                }
                if (fields.style === BS_NULL)
                {
                    return stockObject(NULL_BRUSH);
                }
                if (fields.style === BS_PATTERN || fields.style === BS_PATTERN8X8)
                {
                    return patternBrush(fields.hatch);
                }
                if (fields.style === BS_DIBPATTERN)
                {
                    return dibPatternBrush(host.lockGlobal?.(fields.hatch) ?? fields.hatch,
                        fields.color);
                }
                return fields.style === BS_DIBPATTERNPT
                    ? dibPatternBrush(fields.hatch, fields.color)
                    : objects.create('brush', fields);
            },
        },

        /**
         * A brush over a bitmap, which is what the BS_PATTERN form of a
         * LOGBRUSH describes with its hatch field holding the handle. A handle
         * that is not a bitmap makes no brush.
         */
        CreatePatternBrush: {
            sig: 'HBRUSH CreatePatternBrush(HBITMAP hbm)',
            /** @param {number[]} args */
            handler: ([bitmap])=>patternBrush(bitmap),
        },

        /**
         * A brush over a packed DIB, which the BS_DIBPATTERNPT and BS_DIBPATTERN
         * forms of a LOGBRUSH describe; an HGLOBAL is read where it locks to.
         */
        CreateDIBPatternBrushPt: {
            sig: 'HBRUSH CreateDIBPatternBrushPt(const void *lpPackedDIB, UINT iUsage)',
            /** @param {number[]} args */
            handler: ([packed, usage])=>dibPatternBrush(wholeAddress(packed), usage >>> 0),
        },
        CreateDIBPatternBrush: {
            sig: 'HBRUSH CreateDIBPatternBrush(HGLOBAL hglbDIBPacked, UINT fuColorSpec)',
            /** @param {number[]} args */
            handler: ([packed, usage])=>
                dibPatternBrush(host.lockGlobal?.(wholeAddress(packed)) ?? wholeAddress(packed),
                    usage >>> 0),
        },

        /**
         * The six hatches up to HS_DIAGCROSS; the indices after them up to
         * HS_API_MAX are solid brushes of the colour, and past it there is no
         * brush, the last error untouched (Wine's brush.c test_hatch_brush).
         */
        CreateHatchBrush: {
            sig: 'HBRUSH CreateHatchBrush(int iHatch, COLORREF color)',
            /** @param {number[]} args */
            handler: ([hatch, color])=>{
                const index = wholeAddress(hatch);
                if (index >= HS_API_MAX)
                {
                    return 0;
                }
                return objects.create('brush', index <= HS_DIAGCROSS
                    ? { style: BS_HATCHED, color: color >>> 0, hatch: index }
                    : { style: BS_SOLID, color: color >>> 0, hatch: 0 });
            },
        },

        CreateFontA: {
            sig: 'HFONT CreateFontA(int cHeight, int cWidth, int cEscapement, int cOrientation, '
                + 'int cWeight, DWORD bItalic, DWORD bUnderline, DWORD bStrikeOut, '
                + 'DWORD iCharSet, DWORD iOutPrecision, DWORD iClipPrecision, DWORD iQuality, '
                + 'DWORD iPitchAndFamily, LPCSTR pszFaceName)',
            /** @param {number[]} args */
            handler: args=>objects.create('font', logFont({
                height: args[0] | 0,
                width: args[1] | 0,
                escapement: args[2] | 0,
                orientation: args[3] | 0,
                weight: args[4] | 0,
                italic: args[5] & 0xff,
                underline: args[6] & 0xff,
                strikeOut: args[7] & 0xff,
                charSet: args[8] & 0xff,
                outPrecision: args[9] & 0xff,
                clipPrecision: args[10] & 0xff,
                quality: args[11] & 0xff,
                pitchAndFamily: args[12] & 0xff,
                faceName: wholeAddress(args[13]) === 0
                    ? ''
                    : guest.cstr(args[13], MAX_FACE_NAME),
            })),
        },

        CreateFontIndirectA: {
            sig: 'HFONT CreateFontIndirectA(const LOGFONTA *lplf)',
            /** @param {number[]} args */
            handler: ([logfont])=>(wholeAddress(logfont) === 0
                ? 0
                : objects.create('font', readLogFont(guest, logfont, guest.A))),
        },

        /**
         * The LOGFONT the structure opens with; the full name, style and
         * script after it and the design vector name nothing a face here has.
         * A null pointer is zero with the last error left alone (Wine's
         * test_CreateFontIndirectEx).
         */
        CreateFontIndirectExA: {
            sig: 'HFONT CreateFontIndirectExA(const ENUMLOGFONTEXDVA *)',
            /** @param {number[]} args */
            handler: args=>table.CreateFontIndirectA.handler(args),
        },
        CreateFontIndirectExW: {
            sig: 'HFONT CreateFontIndirectExW(const ENUMLOGFONTEXDVW *)',
            /** @param {number[]} args */
            handler: args=>table.CreateFontIndirectW.handler(args),
        },

        CreateFontIndirectW: {
            sig: 'HFONT CreateFontIndirectW(const LOGFONTW *lplf)',
            /** @param {number[]} args */
            handler: ([logfont])=>(wholeAddress(logfont) === 0
                ? 0
                : objects.create('font', readLogFont(guest, logfont, guest.W))),
        },

        /** CreateFontA with the face name wide. */
        CreateFontW: {
            sig: 'HFONT CreateFontW(int cHeight, int cWidth, int cEscapement, int cOrientation, '
                + 'int cWeight, DWORD bItalic, DWORD bUnderline, DWORD bStrikeOut, '
                + 'DWORD iCharSet, DWORD iOutPrecision, DWORD iClipPrecision, DWORD iQuality, '
                + 'DWORD iPitchAndFamily, LPCWSTR pszFaceName)',
            /** @param {number[]} args */
            handler: args=>objects.create('font', logFont({
                height: args[0] | 0,
                width: args[1] | 0,
                escapement: args[2] | 0,
                orientation: args[3] | 0,
                weight: args[4] | 0,
                italic: args[5] & 0xff,
                underline: args[6] & 0xff,
                strikeOut: args[7] & 0xff,
                charSet: args[8] & 0xff,
                outPrecision: args[9] & 0xff,
                clipPrecision: args[10] & 0xff,
                quality: args[11] & 0xff,
                pitchAndFamily: args[12] & 0xff,
                faceName: (args[13] >>> 0) === 0 ? '' : wideText(args[13], MAX_FACE_NAME),
            })),
        },

        CreateCompatibleBitmap: {
            sig: 'HBITMAP CreateCompatibleBitmap(HDC hdc, int cx, int cy)',
            /** @param {number[]} args */
            handler: ([handle, cx, cy])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                // Documented exactly: a zero extent yields the one-pixel
                // monochrome bitmap rather than a failure.
                if ((cx | 0) <= 0 || (cy | 0) <= 0)
                {
                    return defaultBitmap();
                }
                const selected = objects.get(dc.bitmap);
                const shape = selected?.type === 'bitmap' ? selected.attributes : null;
                if (shape && (shape.section >>> 0) !== 0)
                {
                    // Also documented: over a DIB section, the bitmap made is a
                    // DIB section, in the selected one's format -- its depth,
                    // masks and colours, copied -- with bottom-up rows of its own.
                    const bytes = dibSize(cx | 0, cy | 0, shape.bitCount);
                    const address = bytes > 0xffffffff ? 0 : host.surfaces.allocate(bytes);
                    if (address === 0)
                    {
                        return 0;
                    }
                    return objects.create('bitmap', {
                        width: cx | 0,
                        height: cy | 0,
                        planes: 1,
                        bitCount: shape.bitCount,
                        topDown: false,
                        usage: 0,
                        bits: address,
                        section: address,
                        palette: shape.palette ? [...shape.palette] : undefined,
                        compression: shape.compression,
                        bitfields: [...(shape.bitfields ?? [0, 0, 0])],
                        pelsPerMeter: [0, 0],
                    });
                }
                return deviceBitmap(cx | 0, cy | 0, surfaceOf(dc).bitCount);
            },
        },

        /**
         * lpBits, when there are any, is the whole image in the bitmap's own
         * layout, and it is copied: the buffer is the caller's, free to be
         * reused or freed the moment this returns. A zero width or height is
         * the one-pixel monochrome bitmap, whatever the rest says; a side
         * past 0x7ffffff is ERROR_INVALID_PARAMETER (Wine's test_bitmap).
         */
        CreateBitmap: {
            sig: 'HBITMAP CreateBitmap(int nWidth, int nHeight, UINT nPlanes, UINT nBitCount, '
                + 'const VOID *lpBits)',
            /** @param {number[]} args */
            handler: ([width, height, planes, bitCount, bits])=>{
                if ((width | 0) > MAX_BITMAP_SIDE || (height | 0) > MAX_BITMAP_SIDE)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((width | 0) === 0 || (height | 0) === 0)
                {
                    return defaultBitmap();
                }
                if ((width | 0) < 0 || (height | 0) < 0 || (planes >>> 0) === 0)
                {
                    return 0;
                }
                // A depth between two a bitmap can have is rounded up to the
                // next, as Windows rounds it: three bits is four, and only
                // past 32 is there none.
                const depth = BIT_COUNTS.find(known=>known >= (bitCount >>> 0));
                if ((bitCount >>> 0) === 0 || depth === undefined
                    || !BIT_COUNTS.includes((planes >>> 0) * depth))
                {
                    return 0;
                }
                return deviceBitmap(width | 0, height | 0, depth, planes >>> 0,
                    wholeAddress(bits));
            },
        },

        /**
         * CreateBitmap with its arguments in a BITMAP, whose bmType must be zero.
         * bmWidthBytes is not read: the rows are as wide as the width and depth
         * make them (Wine's test_CreateBitmap).
         */
        CreateBitmapIndirect: {
            sig: 'HBITMAP CreateBitmapIndirect(const BITMAP *pbm)',
            /** @param {number[]} args */
            handler: ([bitmap])=>{
                if (wholeAddress(bitmap) === 0 || guest.u32(bitmap + BITMAP.bmType) !== 0)
                {
                    return 0;
                }
                const layout = guest.u32(bitmap + BITMAP.bmPlanes);
                return table.CreateBitmap.handler([
                    guest.u32(bitmap + BITMAP.bmWidth),
                    guest.u32(bitmap + BITMAP.bmHeight),
                    layout & 0xffff,
                    layout >>> 16,
                    guest.u32(bitmap + BITMAP.bmBits),
                ]);
            },
        },

        /** CreateCompatibleBitmap. */
        CreateDiscardableBitmap: {
            sig: 'HBITMAP CreateDiscardableBitmap(HDC hdc, int cx, int cy)',
            /** @param {number[]} args */
            handler: args=>table.CreateCompatibleBitmap.handler(args),
        },

        /**
         * A bitmap's bits in the device-dependent layout, rows top-down and
         * each padded to a WORD, whatever the bitmap is: a DIB section's
         * DWORD-padded rows, bottom-up or not, are converted on the way. A
         * null buffer asks for the size, and GetBitmapBits reads a negative
         * count as all of it, as Windows does. Each answers with how many
         * bytes it moved.
         */
        GetBitmapBits: {
            sig: 'LONG GetBitmapBits(HBITMAP hbit, LONG cb, LPVOID lpvBits)',
            /** @param {number[]} args */
            handler: ([handle, count, out])=>{
                const bits = bitsOf(handle);
                if (!bits)
                {
                    return 0;
                }
                if (wholeAddress(out) === 0)
                {
                    return bits.size;
                }
                const wanted = (count | 0) < 0 ? bits.size : Math.min(count | 0, bits.size);
                bits.readInto(wholeAddress(out), wanted);
                return wanted;
            },
        },

        SetBitmapBits: {
            sig: 'LONG SetBitmapBits(HBITMAP hbm, DWORD cb, const VOID *pvBits)',
            /** @param {number[]} args */
            handler: ([handle, count, source])=>{
                const bits = bitsOf(handle);
                if (!bits || wholeAddress(source) === 0)
                {
                    return 0;
                }
                const wanted = Math.min(count >>> 0, bits.size);
                bits.writeFrom(wholeAddress(source), wanted);
                return wanted;
            },
        },

        /**
         * A null ppvBits is not refused: the section is created and the pointer
         * simply goes nowhere. The documentation does not say what happens, and
         * a program that asks for a surface it cannot address has not failed at
         * this call. A null pbmi describes nothing to make.
         */
        CreateDIBSection: {
            sig: 'HBITMAP CreateDIBSection(HDC hdc, const BITMAPINFO *pbmi, UINT usage, '
                + 'VOID **ppvBits, HANDLE hSection, DWORD offset)',
            /** @param {number[]} args */
            handler: ([hdc, info, usage, bitsOut, section])=>{
                if (wholeAddress(info) === 0)
                {
                    return 0;
                }
                const header = readBitmapInfoHeader(guest, info);
                if (!isDibHeaderSize(header.size))
                {
                    return 0;
                }
                if (header.compression !== BI_RGB && header.compression !== BI_BITFIELDS)
                {
                    // A run-length encoded DIB has no addressable rows, so there
                    // is no pointer to hand back.
                    return 0;
                }
                if (!BIT_COUNTS.includes(header.bitCount) || header.width <= 0
                    || header.height === 0 || (usage >>> 0) > DIB_PAL_COLORS)
                {
                    return 0;
                }
                // Windows refuses no planes, and several whose product with the
                // depth passes sixteen, and ignores the rest (Wine's
                // test_dib_formats).
                if (header.planes === 0
                    || (header.planes > 1 && header.planes * header.bitCount > 16))
                {
                    return 0;
                }
                if (header.compression === BI_BITFIELDS && ((header.bitCount !== 16
                    && header.bitCount !== 32) || (usage >>> 0) === DIB_PAL_COLORS
                    || [0, 4, 8].some(at=>guest.u32(info + BITMAPINFOHEADER.SIZE + at) === 0)))
                {
                    // Every mask has to name some bits, though not necessarily
                    // the one run of them the documentation asks for.
                    return 0;
                }
                if ((section >>> 0) !== 0)
                {
                    // Backing a section with a file mapping needs a filesystem
                    // that can map one; failing is better than silently handing
                    // back memory that is not the file.
                    return 0;
                }
                // An image whose bytes 32 bits cannot count is refused (Wine's
                // test_dib_formats), and so is one the arena has no room for.
                const bytes = dibSize(header.width, header.height, header.bitCount);
                const address = bytes > 0xffffffff ? 0 : host.surfaces.allocate(bytes);
                if (address === 0)
                {
                    return 0;
                }
                // Fresh pages on Windows, so zeroes: the block a section just
                // deleted comes back from the allocator with its pixels, and a
                // program that draws text into a new section to read its glyphs
                // read the last one's text under its own.
                guest.fill(address, 0, bytes);
                if (wholeAddress(bitsOut) !== 0)
                {
                    guest.setPtr(bitsOut, address);
                }
                const dc = dcOf(hdc);
                const size = header.bitCount <= 8 ? colorTableSize(header.bitCount) : 0;
                const selected = size && (usage >>> 0) === DIB_PAL_COLORS
                    ? objects.get(dc?.palette ?? 0) : null;
                /** @type {PaletteLink | undefined} */
                const paletteLink = selected?.type === 'palette'
                    ? { handle: selected.handle, slot: 0, indices: [], table: [] } : undefined;
                const palette = size
                    ? readColorTable(info + header.size, Math.min(header.clrUsed || size, size),
                        usage >>> 0, dc, colorEntryBytes(header), paletteLink, size)
                    : undefined;
                const bitmap = objects.create('bitmap', {
                    paletteLink,
                    free: paletteLink ? unlinkPalette : undefined,
                    width: header.width,
                    height: Math.abs(header.height),
                    planes: 1,
                    bitCount: header.bitCount,
                    // A negative height means the rows run top-down, which is the
                    // one thing about a DIB that a blitter cannot guess.
                    topDown: header.height < 0,
                    usage: usage >>> 0,
                    bits: address,
                    section: address,
                    palette,
                    // What GetObject hands back of the header the section was
                    // made from. BI_BITFIELDS' masks sit right after the
                    // original forty bytes, which in a V4 or V5 header is
                    // inside the header rather than after it.
                    compression: header.compression,
                    bitfields: header.compression === BI_BITFIELDS
                        ? [0, 4, 8].map(at=>guest.u32(info + BITMAPINFOHEADER.SIZE + at))
                        : [0, 0, 0],
                    pelsPerMeter: [header.xPelsPerMeter ?? 0, header.yPelsPerMeter ?? 0],
                });
                if (bitmap && paletteLink && selected)
                {
                    const links = selected.attributes.dependents ??= [];
                    paletteLink.slot = links.length;
                    links.push(paletteLink);
                }
                return bitmap;
            },
        },

        /**
         * The colour table of the DIB section selected into the DC, changed in
         * place: a program draws with indices and sets what they mean later,
         * and what it sets is what its next blit shows. Both answer how many
         * entries they touched, which is none for a DC over anything else.
         */
        SetDIBColorTable: {
            sig: 'UINT SetDIBColorTable(HDC hdc, UINT iStart, UINT cEntries, const RGBQUAD *prgbq)',
            /** @param {number[]} args */
            handler: ([hdc, start, count, quads])=>{
                const colors = colorTableOf(hdc);
                if (!colors || wholeAddress(quads) === 0)
                {
                    return 0;
                }
                const first = start >>> 0;
                const wanted = Math.min(count >>> 0, Math.max(0, colors.length - first));
                readColorTable(wholeAddress(quads), wanted, 0, null).forEach((color, index)=>{
                    colors[first + index] = color;
                });
                return wanted;
            },
        },

        GetDIBColorTable: {
            sig: 'UINT GetDIBColorTable(HDC hdc, UINT iStart, UINT cEntries, RGBQUAD *prgbq)',
            /** @param {number[]} args */
            handler: ([hdc, start, count, quads])=>{
                const colors = colorTableOf(hdc);
                if (!colors || wholeAddress(quads) === 0)
                {
                    return 0;
                }
                const first = start >>> 0;
                const wanted = Math.min(count >>> 0, Math.max(0, colors.length - first));
                const bytes = new Uint8Array(wanted * 4);
                for (let index = 0; index < wanted; index++)
                {
                    const color = colors[first + index];
                    bytes[index * 4] = color & 0xff;
                    bytes[index * 4 + 1] = (color >>> 8) & 0xff;
                    bytes[index * 4 + 2] = (color >>> 16) & 0xff;
                }
                guest.setBytes(wholeAddress(quads), bytes);
                return wanted;
            },
        },

        /**
         * A device-dependent bitmap, as CreateCompatibleBitmap makes one: the
         * header gives its size and nothing else, and its depth is the DC's
         * -- one bit with no DC at all (Wine's test_createdibitmap, which also
         * finds no check on the header but its compression). With CBM_INIT
         * the bits are converted in as pbmi describes them, which need not be
         * the format the header names; bits that cannot be converted make no
         * bitmap rather than a black one.
         */
        CreateDIBitmap: {
            sig: 'HBITMAP CreateDIBitmap(HDC hdc, const BITMAPINFOHEADER *pbmih, DWORD flInit, '
                + 'const VOID *pjBits, const BITMAPINFO *pbmi, UINT iUsage)',
            /** @param {number[]} args */
            handler: ([hdc, infoHeader, init, bits, info, usage])=>{
                const CBM_INIT = 4;
                if (wholeAddress(infoHeader) === 0)
                {
                    return 0;
                }
                const header = readBitmapInfoHeader(guest, infoHeader);
                const dc = (hdc >>> 0) === 0 ? null : dcOf(hdc);
                if (!isDibHeaderSize(header.size)
                    || IMAGE_COMPRESSIONS.has(header.compression)
                    || header.width < 0 || ((hdc >>> 0) !== 0 && !dc))
                {
                    return 0;
                }
                // No size is CreateCompatibleBitmap's answer to no size, and
                // that pixel is shared: nothing is drawn into it.
                if (header.width === 0 || header.height === 0)
                {
                    return defaultBitmap();
                }
                const bitmap = deviceBitmap(header.width, Math.abs(header.height),
                    dc ? surfaceOf(dc).bitCount : 1);
                if (!bitmap || (init & CBM_INIT) === 0
                    || !wholeAddress(bits) || !wholeAddress(info))
                {
                    return bitmap;
                }
                let ready = false;
                try
                {
                    const at = wholeAddress(info);
                    const lines = Math.abs(readBitmapInfoHeader(guest, at).height);
                    ready = drawing.setDIBits(bitmap, 0, lines, wholeAddress(bits), at,
                        usage >>> 0, dc) > 0;
                    return ready ? bitmap : 0;
                }
                finally
                {
                    if (!ready)
                    {
                        objects.remove(bitmap);
                    }
                }
            },
        },

        CreatePalette: {
            sig: 'HPALETTE CreatePalette(const LOGPALETTE *plpal)',
            /** @param {number[]} args */
            handler: ([logpalette])=>{
                const palette = readLogPalette(guest, logpalette);
                return palette.entries.length === 0 ? 0 : objects.create('palette', palette);
            },
        },

        SetTextColor: {
            sig: 'COLORREF SetTextColor(HDC hdc, COLORREF color)',
            /** @param {number[]} args */
            handler: ([handle, color])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return CLR_INVALID;
                }
                const previous = dc.textColor;
                dc.textColor = color >>> 0;
                return previous;
            },
        },

        GetTextColor: {
            sig: 'COLORREF GetTextColor(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.textColor ?? CLR_INVALID,
        },

        SetBkColor: {
            sig: 'COLORREF SetBkColor(HDC hdc, COLORREF color)',
            /** @param {number[]} args */
            handler: ([handle, color])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return CLR_INVALID;
                }
                const previous = dc.bkColor;
                dc.bkColor = color >>> 0;
                return previous;
            },
        },

        /**
         * COLORREF SetDCBrushColor(HDC hdc, COLORREF color), SetDCPenColor alike
         *
         * The color the DC's DC_BRUSH or DC_PEN stands for; answers the one
         * before, CLR_INVALID for a handle that is no DC.
         */
        SetDCBrushColor: signed(
            'COLORREF SetDCBrushColor(HDC hdc, COLORREF color)',
            setDcColor('Brush', 'dcBrushColor')),
        SetDCPenColor: setDcColor('Pen', 'dcPenColor'),
        /** COLORREF GetDCBrushColor(HDC hdc), GetDCPenColor alike */
        GetDCBrushColor: {
            sig: 'COLORREF GetDCBrushColor(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.dcBrushColor ?? CLR_INVALID,
        },
        GetDCPenColor: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.dcPenColor ?? CLR_INVALID,
        },

        GetBkColor: {
            sig: 'COLORREF GetBkColor(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.bkColor ?? CLR_INVALID,
        },

        SetBkMode: {
            sig: 'int SetBkMode(HDC hdc, int mode)',
            /** @param {number[]} args */
            handler: ([handle, mode])=>{
                const dc = dcOf(handle);
                if (!dc || ((mode | 0) !== TRANSPARENT && (mode | 0) !== OPAQUE))
                {
                    return 0;
                }
                const previous = dc.bkMode;
                dc.bkMode = mode | 0;
                return previous;
            },
        },

        GetBkMode: {
            sig: 'int GetBkMode(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.bkMode ?? 0,
        },

        SetROP2: {
            sig: 'int SetROP2(HDC hdc, int rop2)',
            /** @param {number[]} args */
            handler: ([handle, rop2])=>{
                const dc = dcOf(handle);
                if (!dc || (rop2 | 0) < R2_BLACK || (rop2 | 0) > R2_WHITE)
                {
                    return 0;
                }
                const previous = dc.rop2;
                dc.rop2 = rop2 | 0;
                return previous;
            },
        },

        GetROP2: {
            sig: 'int GetROP2(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.rop2 ?? 0,
        },

        /**
         * ALTERNATE until a program says WINDING; any other mode is refused
         * with zero, as is a handle that is no DC.
         */
        SetPolyFillMode: {
            sig: 'int SetPolyFillMode(HDC hdc, int mode)',
            /** @param {number[]} args */
            handler: ([handle, mode])=>{
                const dc = dcOf(handle);
                if (!dc || ((mode | 0) !== ALTERNATE && (mode | 0) !== WINDING))
                {
                    return 0;
                }
                const previous = dc.polyFillMode;
                dc.polyFillMode = mode | 0;
                return previous;
            },
        },
        GetPolyFillMode: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.polyFillMode ?? 0,
        },

        /**
         * Whether the font mapper should prefer faces drawn for the device's
         * aspect ratio. Every face here is drawn for every ratio, so the
         * flags are kept and the ones they replaced answered, and they change
         * no choice; GDI_ERROR for a handle that is no DC.
         */
        SetMapperFlags: {
            sig: 'DWORD SetMapperFlags(HDC hdc, DWORD flags)',
            /** @param {number[]} args */
            handler: ([handle, flags])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return GDI_ERROR;
                }
                const previous = dc.mapperFlags;
                dc.mapperFlags = flags >>> 0;
                return previous;
            },
        },

        /**
         * The adjustment HALFTONE stretching applies to a source. It is kept,
         * saved with the DC and read back; a structure of the wrong size,
         * with an unknown flag or a field outside its documented range is
         * refused. Stretching does not apply it.
         */
        SetColorAdjustment: {
            sig: 'BOOL SetColorAdjustment(HDC hdc, const COLORADJUSTMENT *lpca)',
            /** @param {number[]} args */
            handler: ([handle, given])=>{
                const dc = dcOf(handle);
                if (!dc || wholeAddress(given) === 0)
                {
                    return 0;
                }
                const bytes = guest.snapshot(wholeAddress(given), COLORADJUSTMENT_SIZE);
                const view = new DataView(bytes.buffer, bytes.byteOffset, COLORADJUSTMENT_SIZE);
                const fields = Array.from({ length: 12 }, (_, index)=>(index < 8
                    ? view.getUint16(index * 2, true) : view.getInt16(index * 2, true)));
                const [size, flags, ...ranged] = fields;
                if (size !== COLORADJUSTMENT_SIZE || (flags & ~CA_FLAGS) !== 0
                    || ranged.some((value, index)=>value < COLOR_ADJUSTMENT_RANGES[index][0]
                        || value > COLOR_ADJUSTMENT_RANGES[index][1]))
                {
                    return 0;
                }
                dc.colorAdjustment = fields;
                return 1;
            },
        },
        GetColorAdjustment: {
            sig: 'BOOL GetColorAdjustment(HDC hdc, LPCOLORADJUSTMENT lpca)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const dc = dcOf(handle);
                if (!dc || wholeAddress(out) === 0)
                {
                    return 0;
                }
                const bytes = new Uint8Array(COLORADJUSTMENT_SIZE);
                const view = new DataView(bytes.buffer);
                dc.colorAdjustment.forEach((/** @type {number} */ value,
                    /** @type {number} */ index)=>view.setUint16(index * 2, value & 0xffff, true));
                guest.setBytes(wholeAddress(out), bytes);
                return 1;
            },
        },

        /**
         * The mode sets the extents it fixes -- one to one for MM_TEXT, the
         * device's inch against the mode's units for the fixed ones, with y
         * turned upwards; MM_ISOTROPIC starts from MM_LOMETRIC's and
         * MM_ANISOTROPIC keeps what was there -- so LPtoDP, DPtoLP and the
         * extent getters answer as the mode says. Drawing does not go through
         * the mapping yet: it draws in device units whatever the mode.
         */
        SetMapMode: {
            sig: 'int SetMapMode(HDC hdc, int iMode)',
            /** @param {number[]} args */
            handler: ([handle, mode])=>{
                const dc = dcOf(handle);
                if (!dc || (mode | 0) < MM_TEXT || (mode | 0) > MM_ANISOTROPIC)
                {
                    return 0;
                }
                const previous = dc.mapMode;
                dc.mapMode = (dc.layout & LAYOUT_RTL) !== 0 ? MM_ANISOTROPIC : mode | 0;
                const extents = extentsOf(mode | 0);
                if (extents)
                {
                    dc.windowExt = extents.windowExt;
                    dc.viewportExt = extents.viewportExt;
                }
                return previous;
            },
        },

        /**
         * The layout, and the one it replaced; GDI_ERROR for no DC. Turning
         * right-to-left on makes the mode MM_ANISOTROPIC, extents kept, and
         * turning it off leaves the mode as it then is. Of the drawing calls,
         * SetDIBitsToDevice places through it; the rest draw in device units.
         */
        SetLayout: {
            sig: 'DWORD SetLayout(HDC hdc, DWORD dwLayout)',
            /** @param {number[]} args */
            handler: ([handle, layout])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return GDI_ERROR;
                }
                const previous = dc.layout;
                dc.layout = layout >>> 0;
                if ((dc.layout & LAYOUT_RTL) !== 0)
                {
                    dc.mapMode = MM_ANISOTROPIC;
                }
                return previous;
            },
        },
        GetLayout: {
            sig: 'DWORD GetLayout(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.layout ?? GDI_ERROR,
        },

        SetGraphicsMode: {
            sig: 'int SetGraphicsMode(HDC hdc, int iMode)',
            /** @param {number[]} args */
            handler: ([handle, mode])=>{
                const dc = dcOf(handle);
                if (!dc || ((mode | 0) !== GM_COMPATIBLE && (mode | 0) !== GM_ADVANCED))
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // Back to compatible only once the world transform is the identity.
                if ((mode | 0) === GM_COMPATIBLE && dc.world)
                {
                    return 0;
                }
                const previous = dc.graphicsMode ?? GM_COMPATIBLE;
                dc.graphicsMode = mode | 0;
                return previous;
            },
        },
        GetGraphicsMode: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                return dc ? dc.graphicsMode ?? GM_COMPATIBLE : 0;
            },
        },

        /**
         * A DC's world transform, which only GM_ADVANCED may change. It maps
         * coordinates through LPtoDP and DPtoLP; the drawing layer does not
         * apply it, and that is reported when one is set.
         */
        SetWorldTransform: {
            sig: 'BOOL SetWorldTransform(HDC hdc, const XFORM *lpxf)',
            /** @param {number[]} args */
            handler: ([handle, xform])=>{
                const dc = dcOf(handle);
                if (!dc || wholeAddress(xform) === 0 || dc.graphicsMode !== GM_ADVANCED)
                {
                    return 0;
                }
                const values = readXform(wholeAddress(xform));
                if (values[0] * values[3] - values[1] * values[2] === 0)
                {
                    return 0;
                }
                setWorld(dc, values);
                return 1;
            },
        },
        GetWorldTransform: {
            sig: 'BOOL GetWorldTransform(HDC hdc, LPXFORM lpxf)',
            /** @param {number[]} args */
            handler: ([handle, xform])=>{
                const dc = dcOf(handle);
                if (!dc || wholeAddress(xform) === 0)
                {
                    return 0;
                }
                writeXform(wholeAddress(xform), dc.world ?? IDENTITY_XFORM);
                return 1;
            },
        },
        ModifyWorldTransform: {
            sig: 'BOOL ModifyWorldTransform(HDC hdc, const XFORM *lpxf, DWORD mode)',
            /** @param {number[]} args */
            handler: ([handle, xform, mode])=>{
                const dc = dcOf(handle);
                if (!dc || dc.graphicsMode !== GM_ADVANCED)
                {
                    return 0;
                }
                if ((mode >>> 0) === MWT_IDENTITY)
                {
                    setWorld(dc, IDENTITY_XFORM);
                    return 1;
                }
                if (wholeAddress(xform) === 0 || ((mode >>> 0) !== MWT_LEFTMULTIPLY
                    && (mode >>> 0) !== MWT_RIGHTMULTIPLY))
                {
                    return 0;
                }
                const given = readXform(wholeAddress(xform));
                const current = dc.world ?? IDENTITY_XFORM;
                setWorld(dc, (mode >>> 0) === MWT_LEFTMULTIPLY
                    ? compose(given, current) : compose(current, given));
                return 1;
            },
        },

        GetMapMode: {
            sig: 'int GetMapMode(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle)?.mapMode ?? 0,
        },

        SetViewportOrgEx: {
            sig: 'BOOL SetViewportOrgEx(HDC hdc, int x, int y, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: args=>setOrigin(args, 'viewportOrg'),
        },

        LPtoDP: {
            sig: 'BOOL LPtoDP(HDC hdc, LPPOINT lppt, int c)',
            /** @param {number[]} args */
            handler: args=>convertPoints(args, true),
        },

        DPtoLP: {
            sig: 'BOOL DPtoLP(HDC hdc, LPPOINT lppt, int c)',
            /** @param {number[]} args */
            handler: args=>convertPoints(args, false),
        },

        OffsetWindowOrgEx: {
            sig: 'BOOL OffsetWindowOrgEx(HDC hdc, int x, int y, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: ([handle, x, y, out])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                if (wholeAddress(out) !== 0)
                {
                    writePoint(guest, out, dc.windowOrg);
                }
                dc.windowOrg = {
                    x: (dc.windowOrg.x | 0) + (x | 0), y: (dc.windowOrg.y | 0) + (y | 0),
                };
                return 1;
            },
        },

        SetWindowOrgEx: {
            sig: 'BOOL SetWindowOrgEx(HDC hdc, int x, int y, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: args=>setOrigin(args, 'windowOrg'),
        },

        SetViewportExtEx: {
            sig: 'BOOL SetViewportExtEx(HDC hdc, int x, int y, LPSIZE lpsz)',
            /** @param {number[]} args */
            handler: args=>setExtent(args, 'viewportExt'),
        },

        SetWindowExtEx: {
            sig: 'BOOL SetWindowExtEx(HDC hdc, int x, int y, LPSIZE lpsz)',
            /** @param {number[]} args */
            handler: args=>setExtent(args, 'windowExt'),
        },

        /** In an open path the move is where the next figure begins. */
        MoveToEx: {
            sig: 'BOOL MoveToEx(HDC hdc, int x, int y, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: args=>{
                const moved = setOrigin(args, 'position');
                const path = dcOf(args[0])?.path;
                if (moved && path?.open)
                {
                    pathMoved(path);
                }
                return moved;
            },
        },

        /**
         * The current position is the drawing's as much as MoveToEx's: the
         * drawing context keeps it on this same record, so a LineTo or a
         * PolyBezierTo has moved it by the time it is read.
         */
        GetCurrentPositionEx: {
            sig: 'BOOL GetCurrentPositionEx(HDC hdc, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: args=>getOrigin(args, 'position'),
        },
        GetViewportOrgEx: {
            sig: 'BOOL GetViewportOrgEx(HDC hdc, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: args=>getOrigin(args, 'viewportOrg'),
        },
        GetWindowOrgEx: {
            sig: 'BOOL GetWindowOrgEx(HDC hdc, LPPOINT lppt)',
            /** @param {number[]} args */
            handler: args=>getOrigin(args, 'windowOrg'),
        },

        GetViewportExtEx: {
            sig: 'BOOL GetViewportExtEx(HDC hdc, LPSIZE lpsize)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const dc = dcOf(handle);
                if (!dc || wholeAddress(out) === 0)
                {
                    return 0;
                }
                writeSize(guest, wholeAddress(out), dc.viewportExt);
                return 1;
            },
        },

        GetWindowExtEx: {
            sig: 'BOOL GetWindowExtEx(HDC hdc, LPSIZE lpsize)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const dc = dcOf(handle);
                if (!dc || wholeAddress(out) === 0)
                {
                    return 0;
                }
                writeSize(guest, wholeAddress(out), dc.windowExt);
                return 1;
            },
        },

        CopyMetaFileA: {
            sig: 'HMETAFILE CopyMetaFileA(HMETAFILE hmfSrc, LPCSTR lpszFile)',
            /** @param {number[]} args */
            handler: args=>copyMetaFile(args, 'CopyMetaFileA'),
        },
        CopyMetaFileW: {
            sig: 'HMETAFILE CopyMetaFileW(HMETAFILE hmfSrc, LPCWSTR lpszFile)',
            /** @param {number[]} args */
            handler: args=>copyMetaFile(args, 'CopyMetaFileW'),
        },

        /**
         * Each record but the end-of-file one goes to the callback. A metafile
         * here holds no other: drawing on a metafile DC is not recorded (which
         * CreateMetaFile reports) and none is made from bits. So the callback
         * is never called and the enumeration completes, TRUE; a handle that
         * is no metafile is FALSE.
         */
        EnumMetaFile: {
            sig: 'BOOL EnumMetaFile(HDC hdc, HMETAFILE hmf, MFENUMPROC proc, LPARAM lParam)',
            /** @param {number[]} args */
            handler: ([, metafile])=>(objects.get(metafile)?.type === 'metafile' ? 1 : 0),
        },

        /**
         * No Windows metafile here holds a record to play, and one handed in
         * from elsewhere is not played: refused, and reported, so the caller
         * draws without it.
         */
        PlayMetaFileRecord: {
            sig: 'BOOL PlayMetaFileRecord(HDC hdc, LPHANDLETABLE lpht, LPMETARECORD lpmr, '
                + 'UINT noObjs)',
            /** @param {number[]} args */
            handler: ([handle, , record])=>{
                if (dcOf(handle) && wholeAddress(record) !== 0)
                {
                    host.divergence?.('PlayMetaFileRecord', 'metafile records are not played');
                }
                return 0;
            },
        },

        StartDocA: { sig: 'int StartDocA(HDC hdc, const DOCINFOA *lpdi)', handler: noPrintJob },
        StartDocW: { sig: 'int StartDocW(HDC hdc, const DOCINFOW *lpdi)', handler: noPrintJob },
        StartPage: { sig: 'int StartPage(HDC hdc)', handler: noPrintJob },
        EndPage: { sig: 'int EndPage(HDC hdc)', handler: noPrintJob },
        EndDoc: { sig: 'int EndDoc(HDC hdc)', handler: noPrintJob },
        AbortDoc: { sig: 'int AbortDoc(HDC hdc)', handler: noPrintJob },
        SetAbortProc: { sig: 'int SetAbortProc(HDC hdc, ABORTPROC proc)', handler: noPrintJob },

        EnumFontFamiliesExA: {
            sig: 'int EnumFontFamiliesExA(HDC hdc, LPLOGFONTA lpLogfont, FONTENUMPROCA lpProc, '
                + 'LPARAM lParam, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: args=>enumerateFaces(args, false, undefined, forwarded(args, 3, true)),
        },

        EnumFontFamiliesExW: {
            sig: 'int EnumFontFamiliesExW(HDC hdc, LPLOGFONTW lpLogfont, FONTENUMPROCW lpProc, '
                + 'LPARAM lParam, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: args=>enumerateFaces(args, true, undefined, forwarded(args, 3, true)),
        },

        /**
         * The older call: a family name where the Ex call takes a LOGFONT, and
         * every character set. Its ENUMLOGFONT and NEWTEXTMETRIC are the
         * leading parts of the Ex call's structures, so the same answers serve.
         */
        EnumFontFamiliesA: {
            sig: 'int EnumFontFamiliesA(HDC hdc, LPCSTR lpszFamily, FONTENUMPROCA lpProc, '
                + 'LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>enumerateFaces([args[0], 0, args[2]], false, {
                charSet: DEFAULT_CHARSET,
                faceName: wholeAddress(args[1]) === 0 ? ''
                    : guest.cstr(wholeAddress(args[1]), MAX_FACE_NAME),
            }, forwarded(args, 3, true)),
        },

        /**
         * EnumFontFamiliesA with the family named in UTF-16 and the
         * callback handed ENUMLOGFONTW and NEWTEXTMETRICW.
         */
        EnumFontFamiliesW: {
            sig: 'int EnumFontFamiliesW(HDC hdc, LPCWSTR lpszFamily, FONTENUMPROCW lpProc, '
                + 'LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>enumerateFaces([args[0], 0, args[2]], true, {
                charSet: DEFAULT_CHARSET,
                faceName: wholeAddress(args[1]) === 0 ? '' : wideText(wholeAddress(args[1]),
                    MAX_FACE_NAME),
            }, forwarded(args, 3, true)),
        },

        /**
         * The oldest call, a face name as EnumFontFamilies takes a family's:
         * its callback reads a LOGFONT and a TEXTMETRIC, the leading parts of
         * what EnumFontFamilies hands, so the same answers serve.
         */
        EnumFontsA: {
            sig: 'int EnumFontsA(HDC hdc, LPCSTR lpLogfont, FONTENUMPROCA lpProc, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>(/** @type {any} */ (table)).EnumFontFamiliesA.handler(args),
        },

        EnumFontsW: {
            sig: 'int EnumFontsW(HDC hdc, LPCWSTR lpLogfont, FONTENUMPROCW lpProc, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>(/** @type {any} */ (table)).EnumFontFamiliesW.handler(args),
        },

        /**
         * A font file the program adds is read and drawn, counted, and
         * enumerated unless it says FR_NOT_ENUM (`font-resources.js`); the
         * spellings without Ex add and remove with no flags. A scalable font
         * resource cannot be written: zero, the documented failure, which an
         * installer notes and moves on from.
         */
        AddFontResourceA: { sig: 'int AddFontResourceA(LPCSTR lpszFilename)',
            handler: (/** @type {number[]} */ [name])=>fontResources.add(nameAt(name, false), 0) },
        AddFontResourceW: { sig: 'int AddFontResourceW(LPCWSTR lpszFilename)',
            handler: (/** @type {number[]} */ [name])=>fontResources.add(nameAt(name, true), 0) },
        AddFontResourceExA: { sig: 'int AddFontResourceExA(LPCSTR name, DWORD fl, PVOID res)',
            handler: (/** @type {number[]} */ [name, flags])=>
                fontResources.add(nameAt(name, false), flags) },
        AddFontResourceExW: { sig: 'int AddFontResourceExW(LPCWSTR name, DWORD fl, PVOID res)',
            handler: (/** @type {number[]} */ [name, flags])=>
                fontResources.add(nameAt(name, true), flags) },
        /**
         * A font the program carries in its own data, private to it: each
         * face it holds is drawn under its family name from here on. Zero,
         * with nothing counted, for bytes that are no font or a platform that
         * takes none.
         */
        AddFontMemResourceEx: {
            sig: 'HANDLE AddFontMemResourceEx(PVOID pFileView, DWORD cjSize, PVOID pvResrved, '
                + 'DWORD *pNumFonts)',
            /** @param {number[]} args */
            handler: ([view, size, , count])=>{
                const add = host.graphics?.addFont;
                if (!add || wholeAddress(view) === 0 || (size >>> 0) === 0
                    || wholeAddress(count) === 0)
                {
                    return 0;
                }
                const bytes = guest.snapshot(wholeAddress(view), size >>> 0);
                const families = fontFamilies(bytes);
                if (families.length === 0)
                {
                    return 0;
                }
                // Loading a face is the browser's, and asynchronous; the call
                // returns once it can be drawn with.
                return Promise.all([...new Set(families)].map(family=>add(family, bytes)))
                    .then(taken=>{
                        // What was measured of these names before was a stand-in's.
                        metricsCache = new WeakMap();
                        advanceTables = new WeakMap();
                        if (!taken.some(Boolean))
                        {
                            return 0;
                        }
                        const counted = new Uint8Array(4);
                        new DataView(counted.buffer).setUint32(0, families.length, true);
                        guest.setBytes(wholeAddress(count), counted);
                        memoryFonts.add(++lastMemoryFont);
                        return lastMemoryFont;
                    });
            },
        },
        RemoveFontResourceA: {
            sig: 'BOOL RemoveFontResourceA(LPCSTR lpFileName)',
            handler: (/** @type {number[]} */ [name])=>fontResources.remove(nameAt(name, false), 0),
        },
        RemoveFontResourceW: {
            sig: 'BOOL RemoveFontResourceW(LPCWSTR lpFileName)',
            handler: (/** @type {number[]} */ [name])=>fontResources.remove(nameAt(name, true), 0),
        },
        RemoveFontResourceExA: { sig: 'BOOL RemoveFontResourceExA(LPCSTR name, DWORD fl, '
                                     + 'PVOID pdv)',
        handler: (/** @type {number[]} */ [name, flags])=>
            fontResources.remove(nameAt(name, false), flags) },
        RemoveFontResourceExW: { sig: 'BOOL RemoveFontResourceExW(LPCWSTR name, DWORD fl, '
                                     + 'PVOID pdv)',
        handler: (/** @type {number[]} */ [name, flags])=>
            fontResources.remove(nameAt(name, true), flags) },
        // The face stays drawable: a run keeps the fonts it was given.
        RemoveFontMemResourceEx: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([handle])=>(memoryFonts.delete(handle >>> 0) ? 1 : 0),
        },

        CreateScalableFontResourceA: {
            sig: 'BOOL CreateScalableFontResourceA(DWORD fdwHidden, LPCSTR lpszFontRes, '
                + 'LPCSTR lpszFontFile, LPCSTR lpszCurrentPath)',
            handler: ()=>0,
        },

        /**
         * The character set of the font the DC has selected, as its
         * TEXTMETRIC reports it, and DEFAULT_CHARSET for a handle that is
         * not a DC, which is the documented failure. A signature is asked
         * for only of a TrueType font; these faces are not ones a program can
         * read tables out of, and TEXTMETRIC says as much, so the signature
         * is the zeros the documentation gives any other font.
         */
        /**
         * One of a character set, an ANSI code page or a font signature's
         * code-page bits, and the CHARSETINFO all three describe: TCI_SRCCHARSET
         * and TCI_SRCCODEPAGE take the value itself where the pointer would
         * be, TCI_SRCFONTSIG reads fsCsb[0] and takes its lowest set bit. A
         * value no set answers to fails and leaves the structure alone.
         */
        TranslateCharsetInfo: {
            sig: 'BOOL TranslateCharsetInfo(DWORD *lpSrc, LPCHARSETINFO lpCs, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([source, out, flags])=>{
                const TCI_SRCCHARSET = 1;
                const TCI_SRCCODEPAGE = 2;
                const TCI_SRCFONTSIG = 3;
                const value = wholeAddress(source);
                let found = null;
                switch (flags >>> 0){
                    case TCI_SRCCHARSET:
                        found = CHARSET_TABLE.find(entry=>entry.charSet === value);
                        break;
                    case TCI_SRCCODEPAGE:
                        found = CHARSET_TABLE.find(entry=>entry.codePage === value);
                        break;
                    case TCI_SRCFONTSIG: {
                        if (value === 0)
                        {
                            break;
                        }
                        const bits = guest.u32(value);
                        found = CHARSET_TABLE.find(entry=>(bits >>> entry.bit & 1) !== 0);
                        break;
                    }
                    default:
                        break;
                }
                if (!found || wholeAddress(out) === 0)
                {
                    return 0;
                }
                // CHARSETINFO: ciCharset, ciACP, then a FONTSIGNATURE of four
                // Unicode-subset dwords and two code-page ones.
                const bytes = new Uint8Array(32);
                const view = new DataView(bytes.buffer);
                view.setUint32(0, found.charSet, true);
                view.setUint32(4, found.codePage, true);
                view.setUint32(24, (1 << found.bit) >>> 0, true);
                guest.setBytes(wholeAddress(out), bytes);
                return 1;
            },
        },

        GetTextCharset: {
            sig: 'UINT GetTextCharset(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                return dc ? currentMetrics(dc).charSet : DEFAULT_CHARSET;
            },
        },

        GetTextCharsetInfo: {
            sig: 'UINT GetTextCharsetInfo(HDC hdc, LPFONTSIGNATURE lpSig, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([handle, signature])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return DEFAULT_CHARSET;
                }
                if ((signature >>> 0) !== 0)
                {
                    guest.fill(wholeAddress(signature), 0, FONTSIGNATURE_SIZE);
                }
                return currentMetrics(dc).charSet;
            },
        },

        /**
         * Zero, a font "treated as a simple Latin font", unless its character
         * set says otherwise: a double-byte set is GCP_DBCS, and Hebrew and
         * Arabic are read in an order that GCP_REORDER announces. No kerning
         * table or extra glyph tables are exposed here, so nothing claims
         * them. GCP_ERROR for a handle that is not a DC.
         */
        GetFontLanguageInfo: {
            sig: 'DWORD GetFontLanguageInfo(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return GCP_ERROR;
                }
                const charSet = currentMetrics(dc).charSet;
                if (DBCS_CHARSETS.has(charSet))
                {
                    return GCP_DBCS;
                }
                return charSet === HEBREW_CHARSET || charSet === ARABIC_CHARSET ? GCP_REORDER : 0;
            },
        },

        ScaleViewportExtEx: {
            sig: 'BOOL ScaleViewportExtEx(HDC, int xn, int dx, int yn, int yd, LPSIZE)',
            /** @param {number[]} args */
            handler: args=>scaleExtent(args, 'viewportExt'),
        },

        ScaleWindowExtEx: {
            sig: 'BOOL ScaleWindowExtEx(HDC, int xn, int xd, int yn, int yd, LPSIZE)',
            /** @param {number[]} args */
            handler: args=>scaleExtent(args, 'windowExt'),
        },

        /**
         * Does nothing and answers FALSE since Windows 2000, the point left
         * as it was (Wine's brush.c test_brush_org).
         */
        FixBrushOrgEx: {
            sig: 'BOOL FixBrushOrgEx(HDC, int x, int y, LPPOINT ptl)',
            handler: ()=>0,
        },

        /**
         * No colour space: image colour management is not done here, and a
         * program that finds none selected does none of its own.
         */
        GetColorSpace: { sig: 'HCOLORSPACE GetColorSpace(HDC hdc)', handler: ()=>0 },

        GetICMProfileA: {
            sig: 'BOOL GetICMProfileA(HDC hdc, LPDWORD pBufSize, LPSTR pszFilename)',
            /** @param {number[]} args */
            handler: args=>icmProfile(args, false),
        },
        GetICMProfileW: {
            sig: 'BOOL GetICMProfileW(HDC hdc, LPDWORD pBufSize, LPWSTR pszFilename)',
            /** @param {number[]} args */
            handler: args=>icmProfile(args, true),
        },

        /**
         * Whether colour management is on for the DC, kept and answered;
         * ICM_QUERY asks without changing it, and it starts off (Wine's icm.c
         * test_SetICMMode). Nothing here manages colour either way.
         */
        SetICMMode: {
            sig: 'int SetICMMode(HDC hdc, int mode)',
            /** @param {number[]} args */
            handler: ([handle, mode])=>{
                const ICM_OFF = 1;
                const ICM_DONE_OUTSIDEDC = 4;
                const ICM_QUERY = 3;
                const dc = dcOf(handle);
                if (!dc || (mode | 0) < ICM_OFF || (mode | 0) > ICM_DONE_OUTSIDEDC)
                {
                    return 0;
                }
                if ((mode | 0) === ICM_QUERY)
                {
                    return dc.icmMode ?? ICM_OFF;
                }
                dc.icmMode = mode | 0;
                return 1;
            },
        },

        /**
         * -1, nothing to enumerate: the one profile GetICMProfile names is
         * not a file a procedure could open.
         */
        EnumICMProfilesA: {
            sig: 'int EnumICMProfilesA(HDC, ICMENUMPROCA, LPARAM)',
            handler: ()=>0xffffffff,
        },
        EnumICMProfilesW: {
            sig: 'int EnumICMProfilesW(HDC, ICMENUMPROCW, LPARAM)',
            handler: ()=>0xffffffff,
        },

        /**
         * No file is ERROR_INVALID_PARAMETER and no DC ERROR_INVALID_HANDLE,
         * in that order; a profile named is taken, and changes nothing drawn.
         */
        SetICMProfileA: {
            sig: 'BOOL SetICMProfileA(HDC hdc, LPSTR lpFileName)',
            /** @param {number[]} args */
            handler: args=>setIcmProfile(args),
        },
        SetICMProfileW: {
            sig: 'BOOL SetICMProfileW(HDC hdc, LPWSTR lpFileName)',
            /** @param {number[]} args */
            handler: args=>setIcmProfile(args),
        },

        Escape: { argBytes: 20, handler: ()=>0 },

        /**
         * No driver escape is implemented, QUERYESCSUPPORT included: zero is
         * the documented answer for one that is not, and a program probing
         * its graphics driver takes it as one.
         */
        ExtEscape: {
            sig: 'int ExtEscape(HDC hdc, int iEscape, int cjInput, LPCSTR lpInData, '
                + 'int cjOutput, LPSTR lpOutData)',
            handler: ()=>0,
        },

        GetDeviceCaps: {
            sig: 'int GetDeviceCaps(HDC hdc, int index)',
            /** @param {number[]} args */
            handler: ([handle, index])=>{
                const dc = dcOf(handle);
                return dc ? deviceCaps(dc, index) : 0;
            },
        },

        /**
         * The bounds in logical units, DCB_SET when there are any and
         * DCB_RESET with an empty rectangle when not; DCB_RESET empties them
         * after they are read. Without a rectangle to write, it answers zero.
         */
        GetBoundsRect: {
            sig: 'UINT GetBoundsRect(HDC hdc, LPRECT lprect, UINT flags)',
            /** @param {number[]} args */
            handler: ([handle, rect, flags])=>{
                const dc = dcOf(handle);
                if (!dc || (flags & ~DCB_RESET) !== 0)
                {
                    return 0;
                }
                const held = dc.boundingRect;
                if ((flags & DCB_RESET) !== 0)
                {
                    dc.boundingRect = null;
                }
                if (wholeAddress(rect) === 0)
                {
                    return 0;
                }
                const corners = held
                    ? [transform(dc, { x: held.left, y: held.top }, false),
                        transform(dc, { x: held.right, y: held.bottom }, false)]
                    : [{ x: 0, y: 0 }, { x: 0, y: 0 }];
                guest.set32s(wholeAddress(rect),
                    [corners[0].x, corners[0].y, corners[1].x, corners[1].y]);
                return held ? DCB_SET : DCB_RESET;
            },
        },

        /**
         * The bounds are kept in device units: DCB_RESET empties them,
         * DCB_ACCUMULATE adds the rectangle given in logical units, an empty
         * one adding nothing, and DCB_ENABLE and DCB_DISABLE turn the
         * accumulation on and off. It answers the state before: whether there
         * were bounds, and whether they were accumulating. While enabled,
         * every pixel a draw changes widens them (the drawing layer's
         * `clipped`).
         */
        SetBoundsRect: {
            sig: 'UINT SetBoundsRect(HDC hdc, const RECT *lprect, UINT flags)',
            /** @param {number[]} args */
            handler: ([handle, rect, flags])=>{
                const dc = dcOf(handle);
                if (!dc || (flags & ~(DCB_SET | DCB_ENABLE | DCB_DISABLE)) !== 0)
                {
                    return 0;
                }
                const before = (dc.boundingRect ? DCB_SET : DCB_RESET)
                    | (dc.boundsState === DCB_ENABLE ? DCB_ENABLE : DCB_DISABLE);
                if ((flags & DCB_RESET) !== 0)
                {
                    dc.boundingRect = null;
                }
                if ((flags & DCB_ACCUMULATE) !== 0 && wholeAddress(rect) !== 0)
                {
                    const { left, top, right, bottom } = readRect(guest, wholeAddress(rect));
                    const a = transform(dc, { x: left, y: top }, true);
                    const b = transform(dc, { x: right, y: bottom }, true);
                    const added = { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y),
                        right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
                    if (left < right && top < bottom)
                    {
                        const was = dc.boundingRect;
                        dc.boundingRect = was ? {
                            left: Math.min(was.left, added.left),
                            top: Math.min(was.top, added.top),
                            right: Math.max(was.right, added.right),
                            bottom: Math.max(was.bottom, added.bottom),
                        } : added;
                    }
                }
                if ((flags & DCB_ENABLE) !== 0)
                {
                    dc.boundsState = DCB_ENABLE;
                }
                else if ((flags & DCB_DISABLE) !== 0)
                {
                    dc.boundsState = DCB_DISABLE;
                }
                return before;
            },
        },

        /**
         * A DC put back to the device mode given. There is one display mode
         * here and a DC's own settings are the program's to change, so nothing
         * is reset; the call answers the DC's own handle, which is what Windows
         * answers with on success.
         */
        ResetDCA: {
            sig: 'HDC ResetDCA/W(HDC hdc, const DEVMODEA/W *lpInitData)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle) ? handle >>> 0 : 0,
        },
        ResetDCW: {
            sig: 'HDC ResetDCA/W(HDC hdc, const DEVMODEA/W *lpInitData)',
            /** @param {number[]} args */
            handler: ([handle])=>dcOf(handle) ? handle >>> 0 : 0,
        },

        GetTextMetricsW: {
            sig: 'BOOL GetTextMetricsW(HDC hdc, LPTEXTMETRICW lptm)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const dc = dcOf(handle);
                if (!dc || (out >>> 0) === 0)
                {
                    return 0;
                }
                writeTextMetrics(guest, out, currentMetrics(dc), guest.W);
                return 1;
            },
        },

        GetTextExtentPoint32W: {
            sig: 'BOOL GetTextExtentPoint32W(HDC hdc, LPCWSTR lpString, int c, LPSIZE psizl)',
            /** @param {number[]} args */
            handler: ([handle, string, count, out])=>{
                const dc = dcOf(handle);
                if (!dc || (count | 0) < 0)
                {
                    return 0;
                }
                const text = wholeAddress(string) === 0 ? '' : wideText(string, count | 0, true);
                writeSize(guest, out, { cx: extentOf(dc, text), cy: currentMetrics(dc).height });
                return 1;
            },
        },

        /**
         * The average width of the DC's font as dialog units are measured
         * by it - the extent of the 52 Latin letters, halved and rounded up
         * over 26 - with the font's metrics and height where asked. A
         * handle that is not a DC answers 0 and leaves both alone.
         */
        GdiGetCharDimensions: {
            sig: 'LONG GdiGetCharDimensions(HDC hdc, LPTEXTMETRICW lptm, LONG *height)',
            /** @param {number[]} args */
            handler: ([handle, out, height])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                const metrics = currentMetrics(dc);
                if (wholeAddress(out) !== 0)
                {
                    writeTextMetrics(guest, wholeAddress(out), metrics, guest.W);
                }
                if (wholeAddress(height) !== 0)
                {
                    guest.setBytes(wholeAddress(height), u32Bytes([metrics.height]));
                }
                return averageWidthOf(dc);
            },
        },

        /**
         * The code page the DC's font's character set stands for: the
         * system's ANSI page for DEFAULT_CHARSET and for a handle that is not
         * a DC, its OEM page for OEM_CHARSET, the Macintosh Roman page for
         * MAC_CHARSET, and TranslateCharsetInfo's page for every other set.
         */
        GdiGetCodePage: {
            sig: 'DWORD GdiGetCodePage(HDC hdc)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const dc = dcOf(handle);
                const charSet = dc ? currentMetrics(dc).charSet : DEFAULT_CHARSET;
                const MAC_CHARSET = 77;
                if (charSet === OEM_CHARSET)
                {
                    return OEM_PAGE;
                }
                if (charSet === MAC_CHARSET)
                {
                    return 10000;
                }
                return CHARSET_TABLE.find(entry=>entry.charSet === charSet)?.codePage ?? ANSI_PAGE;
            },
        },

        /**
         * The whole string's extent, each prefix's extent in lpnDx, and in
         * lpnFit how many characters fit within nMaxExtent; the I form takes
         * glyph indices, which are characters here.
         */
        GetTextExtentExPointA: {
            sig: 'BOOL GetTextExtentExPointA/W/I(HDC hdc, LPCSTR/LPCWSTR/LPWORD text, int count, '
                + 'int nMaxExtent, LPINT lpnFit, LPINT lpnDx, LPSIZE lpSize)',
            /** @param {number[]} args */
            handler: args=>textExtentEx(args, (string, count)=>guest.text(
                string, false, count, true)),
        },
        GetTextExtentExPointW: {
            sig: 'BOOL GetTextExtentExPointA/W/I(HDC hdc, LPCSTR/LPCWSTR/LPWORD text, int count, '
                + 'int nMaxExtent, LPINT lpnFit, LPINT lpnDx, LPSIZE lpSize)',
            /** @param {number[]} args */
            handler: args=>textExtentEx(args, (string, count)=>wideText(string, count, true)),
        },
        GetTextExtentExPointI: {
            sig: 'BOOL GetTextExtentExPointA/W/I(HDC hdc, LPCSTR/LPCWSTR/LPWORD text, int count, '
                + 'int nMaxExtent, LPINT lpnFit, LPINT lpnDx, LPSIZE lpSize)',
            /** @param {number[]} args */
            handler: args=>textExtentEx(args, (string, count)=>wideText(string, count, true)),
        },

        /**
         * Zero: a font here reports no TMPF_TRUETYPE, and a font that is not
         * an outline font has no outline metrics. A TrueType face on Windows
         * would answer them, so the refusal is reported.
         */
        GetOutlineTextMetricsA: {
            sig: 'UINT GetOutlineTextMetricsA/W(HDC hdc, UINT cjCopy, LPOUTLINETEXTMETRIC potm)',
            /** @param {number[]} args */
            handler: ([handle])=>noOutlineMetrics(handle, 'GetOutlineTextMetricsA'),
        },
        GetOutlineTextMetricsW: {
            sig: 'UINT GetOutlineTextMetricsA/W(HDC hdc, UINT cjCopy, LPOUTLINETEXTMETRIC potm)',
            /** @param {number[]} args */
            handler: ([handle])=>noOutlineMetrics(handle, 'GetOutlineTextMetricsW'),
        },

        /** None: a font here spaces every pair of characters by their widths. */
        GetKerningPairsA: {
            sig: 'DWORD GetKerningPairsA/W(HDC hdc, DWORD nPairs, LPKERNINGPAIR lpKernPair)',
            handler: ()=>0,
        },
        GetKerningPairsW: {
            sig: 'DWORD GetKerningPairsA/W(HDC hdc, DWORD nPairs, LPKERNINGPAIR lpKernPair)',
            handler: ()=>0,
        },

        /**
         * The one range a font here covers, from its first character to its
         * last; with no buffer, the size the GLYPHSET needs.
         */
        GetFontUnicodeRanges: {
            sig: 'DWORD GetFontUnicodeRanges(HDC hdc, LPGLYPHSET lpgs)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                const size = 20;
                if (wholeAddress(out) !== 0)
                {
                    const { firstChar, lastChar } = currentMetrics(dc);
                    const glyphs = lastChar - firstChar + 1;
                    guest.set32s(wholeAddress(out), [size, 0, glyphs, 1,
                        (firstChar & 0xffff | glyphs << 16) >>> 0]);
                }
                return size;
            },
        },

        /**
         * A font here is no TrueType file, but its 'cmap' table is answered:
         * a text layout that finds glyphs by reading the font's own character
         * map, rather than by GetGlyphIndices, otherwise finds none and draws
         * every character as a missing-glyph box. The map says what
         * GetGlyphIndices does -- a glyph index is the character code, over
         * the font's range. Every other table, and the whole file, is
         * GDI_ERROR.
         */
        GetFontData: {
            sig: 'DWORD GetFontData(HDC hdc, DWORD dwTable, DWORD dwOffset, PVOID pvBuffer, '
                + 'DWORD cjBuffer)',
            /** @param {number[]} args */
            handler: ([handle, tag, offset, out, size])=>{
                const dc = dcOf(handle);
                if (!dc || (tag >>> 0) !== CMAP_TAG)
                {
                    return GDI_ERROR;
                }
                const { firstChar, lastChar } = currentMetrics(dc);
                const data = characterMap(firstChar, lastChar);
                if ((offset >>> 0) > data.length)
                {
                    return GDI_ERROR;
                }
                if (wholeAddress(out) === 0 || (size >>> 0) === 0)
                {
                    return data.length - (offset >>> 0);
                }
                const part = data.subarray(offset >>> 0,
                    Math.min(data.length, (offset >>> 0) + (size >>> 0)));
                guest.setBytes(wholeAddress(out), part);
                return part.length;
            },
        },

        /**
         * Kept on the DC; the extra space is not spread through the breaks
         * text is drawn with, which is reported when there is any.
         */
        SetTextJustification: {
            sig: 'BOOL SetTextJustification(HDC hdc, int extra, int count)',
            /** @param {number[]} args */
            handler: ([handle, extra, count])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                dc.justification = { extra: extra | 0, count: count | 0 };
                return 1;
            },
        },

        /**
         * Left to right, one glyph per character, placed by its advance:
         * the arrays the results name are filled as far as they reach, and
         * the answer is the string's extent, width low and height high.
         */
        GetCharacterPlacementA: {
            sig: 'DWORD GetCharacterPlacementA/W(HDC hdc, LPCSTR/LPCWSTR lpString, int nCount, '
                + 'int nMexExtent, LPGCP_RESULTS lpResults, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: args=>characterPlacement(args, false),
        },
        GetCharacterPlacementW: {
            sig: 'DWORD GetCharacterPlacementA/W(HDC hdc, LPCSTR/LPCWSTR lpString, int nCount, '
                + 'int nMexExtent, LPGCP_RESULTS lpResults, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: args=>characterPlacement(args, true),
        },

        GetCharWidth32W: {
            sig: 'BOOL GetCharWidth32W(HDC hdc, UINT iFirst, UINT iLast, LPINT lpBuffer)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>
                writeWidths(handle, first >>> 0, last >>> 0, out, 4, width=>[width], 0xffff),
        },

        /**
         * Each character's own advance, measured as GetCharWidth measures it,
         * as the black box, with no bearing either side: real bearings need
         * a rasterised glyph, and text laid out against these widths stays
         * consistent with what is drawn and with every other measurement.
         */
        GetCharABCWidthsA: {
            sig: 'BOOL GetCharABCWidthsA(HDC hdc, UINT wFirst, UINT wLast, LPABC lpABC)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>
                writeWidths(handle, first >>> 0, last >>> 0, out, ABC_SIZE,
                    width=>[0, width, 0], 0xff),
        },

        /**
         * The widths by glyph index -- the list given, or the run from the
         * first -- where an index is the character GetGlyphIndices named.
         */
        GetCharABCWidthsI: {
            sig: 'BOOL GetCharABCWidthsI(HDC hdc, UINT giFirst, UINT cgi, LPWORD pgi, LPABC pabc)',
            /** @param {number[]} args */
            handler: args=>glyphWidths(args, ABC_SIZE, width=>[0, width, 0]),
        },
        GetCharWidthI: {
            sig: 'BOOL GetCharWidthI(HDC hdc, UINT giFirst, UINT cgi, LPWORD pgi, LPINT piWidths)',
            /** @param {number[]} args */
            handler: args=>glyphWidths(args, 4, width=>[width]),
        },

        /**
         * The same widths as floats; a null DC or buffer is refused.
         * GetCharWidthFloat answers a sixteenth of the width, as Windows does
         * whatever its documentation says (decisions.md A253).
         */
        GetCharABCWidthsFloatA: {
            sig: 'BOOL GetCharABCWidthsFloatA(HDC, UINT iFirst, UINT iLast, LPABCFLOAT)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>writeWidths(handle, first >>> 0, last >>> 0,
                out, ABC_SIZE, width=>[0, floatBits(width), 0], 0xff),
        },
        GetCharABCWidthsFloatW: {
            sig: 'BOOL GetCharABCWidthsFloatW(HDC, UINT iFirst, UINT iLast, LPABCFLOAT)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>writeWidths(handle, first >>> 0, last >>> 0,
                out, ABC_SIZE, width=>[0, floatBits(width), 0], 0xffff),
        },
        GetCharWidthFloatA: {
            sig: 'BOOL GetCharWidthFloatA(HDC, UINT iFirst, UINT iLast, PFLOAT)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>writeWidths(handle, first >>> 0, last >>> 0,
                out, 4, width=>[floatBits(width / 16)], 0xff),
        },
        GetCharWidthFloatW: {
            sig: 'BOOL GetCharWidthFloatW(HDC, UINT iFirst, UINT iLast, PFLOAT)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>writeWidths(handle, first >>> 0, last >>> 0,
                out, 4, width=>[floatBits(width / 16)], 0xffff),
        },

        GetCharABCWidthsW: {
            sig: 'BOOL GetCharABCWidthsW(HDC hdc, UINT wFirst, UINT wLast, LPABC lpABC)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>
                writeWidths(handle, first >>> 0, last >>> 0, out, ABC_SIZE,
                    width=>[0, width, 0], 0xffff),
        },

        /**
         * A glyph's metrics, from the same measurements text is laid out
         * with. Its outline or bitmap is the font engine's, which is not
         * reached from here: those formats are refused, and that reported.
         */
        GetGlyphOutlineA: {
            sig: 'DWORD GetGlyphOutlineA/W(HDC hdc, UINT uChar, UINT fuFormat, '
                + 'LPGLYPHMETRICS lpgm, DWORD cjBuffer, LPVOID pvBuffer, const MAT2 *lpmat2)',
            /** @param {number[]} args */
            handler: args=>glyphOutline(args, 'GetGlyphOutlineA'),
        },
        GetGlyphOutlineW: {
            sig: 'DWORD GetGlyphOutlineA/W(HDC hdc, UINT uChar, UINT fuFormat, '
                + 'LPGLYPHMETRICS lpgm, DWORD cjBuffer, LPVOID pvBuffer, const MAT2 *lpmat2)',
            /** @param {number[]} args */
            handler: args=>glyphOutline(args, 'GetGlyphOutlineW'),
        },

        /**
         * A character's glyph is its own code within the font's range: the
         * font engine's table of glyphs is not reached from here, which is
         * reported. One outside the range is the default character, or
         * 0xffff under GGI_MARK_NONEXISTING_GLYPHS.
         */
        GetGlyphIndicesA: {
            sig: 'DWORD GetGlyphIndicesA/W(HDC hdc, LPCSTR/LPCWSTR lpstr, int c, LPWORD pgi, '
                + 'DWORD fl)',
            /** @param {number[]} args */
            handler: args=>glyphIndices(args, false),
        },
        GetGlyphIndicesW: {
            sig: 'DWORD GetGlyphIndicesA/W(HDC hdc, LPCSTR/LPCWSTR lpstr, int c, LPWORD pgi, '
                + 'DWORD fl)',
            /** @param {number[]} args */
            handler: args=>glyphIndices(args, true),
        },

        GetTextMetricsA: {
            sig: 'BOOL GetTextMetricsA(HDC hdc, LPTEXTMETRICA lptm)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                writeTextMetrics(guest, out, currentMetrics(dc), guest.A);
                return 1;
            },
        },

        /**
         * With a buffer, the bytes written before the terminator, the name
         * cut to fit; with none, the size a buffer needs, terminator and all.
         * A count of zero writes nothing.
         */
        GetTextFaceA: {
            sig: 'int GetTextFaceA(HDC hdc, int c, LPSTR lpName)',
            /** @param {number[]} args */
            handler: ([handle, count, out])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                const name = encodeAnsi(currentFace(dc));
                if (wholeAddress(out) === 0)
                {
                    return name.length + 1;
                }
                if ((count | 0) <= 0)
                {
                    return 0;
                }
                const kept = name.subarray(0, (count | 0) - 1);
                guest.setBytes(wholeAddress(out), Uint8Array.of(...kept, 0));
                return kept.length;
            },
        },

        /**
         * As the ANSI call, but what a buffer was given counts the terminator
         * too, as Windows' wide call does.
         */
        GetTextFaceW: {
            sig: 'int GetTextFaceW(HDC hdc, int c, LPWSTR lpName)',
            /** @param {number[]} args */
            handler: ([handle, count, out])=>{
                const dc = dcOf(handle);
                if (!dc)
                {
                    return 0;
                }
                const name = currentFace(dc);
                if (wholeAddress(out) === 0)
                {
                    return name.length + 1;
                }
                if ((count | 0) <= 0)
                {
                    return 0;
                }
                const kept = name.slice(0, (count | 0) - 1);
                guest.setBytes(wholeAddress(out), utf16z(kept));
                return kept.length + 1;
            },
        },

        /**
         * The font the DC draws with as realized: flags, a cache number and
         * an instance id, which GetFontFileInfo and GetFontFileData take. The
         * newer call reads its structure's size first and answers its 16- or
         * 24-byte form, any other size refused. Flags 1 is a face that is no
         * outline font, as GetOutlineTextMetrics answers for every face here;
         * no style is simulated, the browser draws the weight and slant asked.
         */
        GdiRealizationInfo: {
            sig: 'BOOL GdiRealizationInfo(HDC hdc, DWORD *info)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const realized = realizationOf(handle);
                if (!realized || wholeAddress(out) === 0)
                {
                    return 0;
                }
                guest.setBytes(wholeAddress(out), u32Bytes([1, 1, realized]));
                return 1;
            },
        },
        GetFontRealizationInfo: {
            sig: 'BOOL GetFontRealizationInfo(HDC hdc, struct font_realization_info *info)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const realized = realizationOf(handle);
                if (!realized || wholeAddress(out) === 0)
                {
                    return 0;
                }
                const size = guest.u32(wholeAddress(out));
                if (size !== 16 && size !== 24)
                {
                    return 0;
                }
                // size, flags, cache_num, instance_id; then unique, face_index
                // and simulations as two words.
                guest.setBytes(wholeAddress(out),
                    u32Bytes([size, 1, 1, realized, 0, 0].slice(0, size / 4)));
                return 1;
            },
        },
        /**
         * The file a realized font came from. Faces here are drawn through the
         * browser and come from no file, so the answer is an empty one: no
         * time, no size, an empty path -- what Windows answers for a font
         * added from memory -- and no byte of data to read. The size needed is
         * told even when the buffer is short, as Windows tells it.
         */
        GetFontFileInfo: {
            sig: 'BOOL GetFontFileInfo(DWORD instance_id, DWORD file_index, '
                + 'struct font_fileinfo *info, SIZE_T size, SIZE_T *needed)',
            /** @param {number[]} args */
            handler: ([instance, index, out, size, needed])=>{
                if (!isRealization(instance) || (index >>> 0) !== 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // FILETIME, LARGE_INTEGER, then the path's terminator alone.
                const bytes = new Uint8Array(18);
                if (wholeAddress(needed) !== 0)
                {
                    guest.setBytes(wholeAddress(needed), u32Bytes([bytes.length]));
                }
                if (wholeAddress(out) === 0 || (size >>> 0) < bytes.length)
                {
                    host.setLastError?.(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.setBytes(wholeAddress(out), bytes);
                return 1;
            },
        },
        GetFontFileData: {
            sig: 'BOOL GetFontFileData(DWORD instance_id, DWORD file_index, UINT64 offset, '
                + 'void *buff, SIZE_T size)',
            /** @param {number[]} args */
            handler: ([instance, index, offsetLow, offsetHigh, , size])=>{
                if (!isRealization(instance) || (index >>> 0) !== 0
                    || (offsetLow | offsetHigh | size) !== 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return 1;
            },
        },

        /**
         * The count is authoritative and the string need not be terminated,
         * as with TextOut.
         */
        GetTextExtentPoint32A: {
            sig: 'BOOL GetTextExtentPoint32A(HDC hdc, LPCSTR lpString, int c, LPSIZE psizl)',
            /** @param {number[]} args */
            handler: ([handle, string, count, out])=>{
                const dc = dcOf(handle);
                if (!dc || (count | 0) < 0)
                {
                    return 0;
                }
                const text = wholeAddress(string) === 0 || (count | 0) === 0
                    ? ''
                    : guest.text(wholeAddress(string), false, count | 0, true);
                writeSize(guest, out, { cx: extentOf(dc, text), cy: currentMetrics(dc).height });
                return 1;
            },
        },

        /**
         * One advance per character of the range, in the context's font.
         * GetCharWidthA is the same call under its older name.
         */
        GetCharWidth32A: {
            sig: 'BOOL GetCharWidth32A(HDC hdc, UINT iFirst, UINT iLast, LPINT lpBuffer)',
            /** @param {number[]} args */
            handler: ([handle, first, last, out])=>
                writeWidths(handle, first >>> 0, last >>> 0, out, 4, width=>[width], 0xff),
        },
    };

    // The older name for the same call: the same arguments, the same
    // SIZE written, and an installer's engine measures with it.
    const aliased = {
        ...table,
        GetTextExtentPointA: table.GetTextExtentPoint32A,
        GetCharWidthA: table.GetCharWidth32A,
        GetTextExtentPointW: table.GetTextExtentPoint32W,
        GetCharWidthW: table.GetCharWidth32W,
    };
    metafiles.install(aliased);

    /**
     * The character cell dialogs are laid out against in a font: the
     * average width of the alphabet in both cases, as the dialog manager
     * measures it, and the font's height. Null without an engine, when the
     * layout keeps the cell its estimate was made for, and for a handle
     * that is not a font.
     *
     * @param {number} handle
     * @returns {{ width: number, height: number } | null}
     */
    const fontUnitsOf = handle=>{
        const record = objects.get(handle);
        if (record?.type !== 'font')
        {
            return null;
        }
        const known = windowsMetrics(record.attributes);
        if (known)
        {
            return { ...known.cell };
        }
        const measured = host.graphics?.fontMetrics?.(record.attributes);
        if (!measured)
        {
            return null;
        }
        const alphabet = host.graphics?.textWidth?.(record.attributes, ALPHABET)
            ?? ALPHABET.length * measured.aveCharWidth;
        return {
            width: Math.floor((Math.floor(alphabet / 26) + 1) / 2),
            height: measured.height,
        };
    };

    /**
     * The bounds are where GDI draws. On a whole-window DC the client
     * that OpenGL draws into is smaller. A null rectangle means the screen.
     * @param {number} hwnd @param {Rect | null} bounds
     * @param {boolean} [background] @param {Rect | null} [client]
     */
    const windowContext = (hwnd, bounds, background = false, client = bounds)=>{
        const dc = createContext(hwnd >>> 0, 'window');
        dc.bounds = bounds;
        dc.client = client;
        dc.background = background;
        return dc.hdc;
    };

    return {
        table: aliased,
        windowContext,
        windowDcs: {
            /** @param {number} hwnd @param {Rect | null} [bounds] @param {Rect | null} [client] */
            get: (hwnd, bounds = null, client = bounds)=>windowContext(hwnd, bounds, false, client),
            background: ()=>windowContext(0, null, true),
            /** @param {number} hwnd @param {number} hdc */
            release: (hwnd, hdc)=>table.ReleaseDC.handler([hwnd, hdc]),

            /**
             * A class DC can move to another window even at the same bounds.
             * @param {number} hdc @param {Rect} bounds @param {number} hwnd @param {Rect} client
             */
            rebind(hdc, bounds, hwnd, client){
                const dc = dcOf(hdc);
                if (!dc || dc.kind !== 'window')
                {
                    return;
                }
                dc.client = client;
                const was = dc.bounds;
                if (dc.window !== (hwnd >>> 0))
                {
                    dc.window = hwnd >>> 0;
                    dc.key = null;
                }
                else if (was && was.left === bounds.left && was.top === bounds.top
                    && was.right === bounds.right && was.bottom === bounds.bottom)
                {
                    return;
                }
                dc.bounds = bounds;
                dc.boundSurface = null;
            },
        },

        /**
         * A bitmap's size, or null for a handle that is not a bitmap: what an
         * image list divides a strip by to count the images in it.
         *
         * @param {number} handle
         * @returns {{ width: number, height: number } | null}
         */
        bitmapSize(handle){
            const record = objects.get(handle >>> 0);
            return record && record.type === 'bitmap'
                ? { width: record.attributes.width, height: record.attributes.height }
                : null;
        },

        /**
         * A bitmap's pixels as 32-bit BGRA, top line first, read as
         * GetDIBits reads them -- a monochrome one's set bits white -- or
         * null for a handle that is not a bitmap: what an icon or a cursor a
         * program makes of two bitmaps is drawn from.
         *
         * @param {number} handle
         * @returns {{ width: number, height: number, bgra: Uint8Array } | null}
         */
        bitmapPixels(handle){
            const record = objects.get(handle >>> 0);
            if (!record || record.type !== 'bitmap')
            {
                return null;
            }
            const { width, height } = record.attributes;
            if (!(width > 0 && height > 0))
            {
                return null;
            }
            const bgra = new Uint8Array(width * height * 4);
            const header = { size: 40, width, height: -height, planes: 1, bitCount: 32,
                compression: 0 };
            const written = lend(handle >>> 0, (/** @type {number} */ source)=>
                drawing.bound(source, false)?.getDIBits(source >>> 0, {
                    header, bits: bgra, masks: [], colors: [], startScan: 0, scanLines: height,
                }) ?? null);
            return written ? { width, height, bgra } : null;
        },

        /**
         * A device-dependent bitmap of bits this layer holds, in CreateBitmap's
         * layout - rows top-down, padded to a WORD - copied: what GetIconInfo
         * hands out as an icon's mask and colour, bitmaps the caller owns.
         *
         * @param {number} width @param {number} height @param {number} bitCount
         * @param {Uint8Array} pixels
         * @returns {number} the bitmap, or 0 where it cannot be made
         */
        bitmapFromBits(width, height, bitCount, pixels){
            return deviceBitmap(width, height, bitCount, 1, pixels);
        },

        /**
         * CopyImage of a bitmap: a new one, stretched to the size asked for
         * (zero keeps the side), drawn through StretchBlt as Windows copies
         * it. LR_CREATEDIBSECTION makes a DIB section of the original's depth
         * and colours, and outranks LR_MONOCHROME; LR_MONOCHROME makes a
         * monochrome bitmap; otherwise the copy is a device bitmap - of the
         * display's depth, or monochrome where the original is a monochrome
         * bitmap or a one-bit section whose two colours are black and white
         * (Wine's cursoricon test_CopyImage_Bitmap).
         *
         * @param {number} handle @param {number} width @param {number} height
         * @param {number} flags
         * @returns {number} the copy, or 0 for a handle that is no bitmap
         */
        copyBitmap(handle, width, height, flags){
            const LR_MONOCHROME = 0x1;
            const LR_CREATEDIBSECTION = 0x2000;
            const record = objects.get(handle >>> 0);
            if (!record || record.type !== 'bitmap')
            {
                return 0;
            }
            const source = record.attributes;
            const across = (width | 0) > 0 ? width | 0 : source.width;
            const down = (height | 0) > 0 ? height | 0 : source.height;
            /** @param {number} colour */
            const blackOrWhite = colour=>(colour & 0xffffff) === 0
                || (colour & 0xffffff) === 0xffffff;
            const monochrome = source.bitCount === 1 && ((source.section >>> 0) === 0
                || (source.palette?.length === 2 && source.palette.every(blackOrWhite)
                    && (source.palette[0] & 0xffffff) !== (source.palette[1] & 0xffffff)));
            let copy;
            if ((flags & LR_CREATEDIBSECTION) !== 0)
            {
                const bytes = dibSize(across, down, source.bitCount);
                const address = bytes > 0xffffffff ? 0 : host.surfaces.allocate(bytes);
                if (address === 0)
                {
                    return 0;
                }
                guest.fill(address, 0, bytes);
                // A device bitmap's colours are the display's: black and white
                // for a monochrome one, none to copy for a deeper one.
                const palette = source.palette ? [...source.palette]
                    : source.bitCount === 1 ? [0x000000, 0xffffff] : undefined;
                copy = objects.create('bitmap', {
                    width: across, height: down, planes: 1, bitCount: source.bitCount,
                    topDown: false, usage: 0, bits: address, section: address, palette,
                    compression: source.compression ?? 0,
                    bitfields: [...(source.bitfields ?? [0, 0, 0])], pelsPerMeter: [0, 0],
                });
            }
            else
            {
                copy = deviceBitmap(across, down,
                    (flags & LR_MONOCHROME) !== 0 || monochrome ? 1 : screen.bitsPerPixel);
            }
            if (copy === 0)
            {
                return 0;
            }
            /** @param {string} name @param {...number} args */
            const call = (name, ...args)=>(/** @type {any} */ (aliased))[name].handler(args);
            lend(copy, (/** @type {number} */ target)=>lend(handle >>> 0,
                (/** @type {number} */ from)=>call('StretchBlt', target, 0, 0, across, down,
                    from, 0, 0, source.width, source.height, SRCCOPY)));
            return copy;
        },

        /**
         * The rectangle a region object holds, or null for a handle that is
         * not a region: what user32 reads when a program names an area to
         * repaint by a region rather than by a rectangle.
         *
         * @param {number} handle
         * @returns {{ left: number, top: number, right: number, bottom: number } | null}
         */
        regionBox(handle){
            const record = objects.get(handle >>> 0);
            return record && record.type === 'region' ? { ...record.attributes } : null;
        },

        /**
         * Makes a region object the caller owns hold a rectangle, or the
         * pieces of an area, as GetUpdateRgn fills in the region it is handed.
         *
         * @param {number} handle
         * @param {{ left: number, top: number, right: number, bottom: number }
         *     | { left: number, top: number, right: number, bottom: number }[]} rect
         * @returns {boolean} false for a handle that is not a region
         */
        setRegion(handle, rect){
            if (Array.isArray(rect))
            {
                return drawing.setRegionArea(handle, rect);
            }
            const record = objects.get(handle >>> 0);
            if (!record || record.type !== 'region')
            {
                return false;
            }
            record.attributes = { left: rect.left, top: rect.top, right: rect.right,
                bottom: rect.bottom };
            return true;
        },

        /**
         * Drawing for the window manager: the frames, captions and controls
         * it paints itself, through the same engine and the same contexts a
         * program draws with, and with strings that never lived in guest
         * memory. Every call answers false when the context has no pixels.
         */
        draw: {
            solidBrush,

            /**
             * A DC moved to an item's corner and clipped to it, as a control
             * hands one to its parent's WM_DRAWITEM: SaveDC, the viewport
             * moved by the corner, the clip cut to the item's size from (0,0).
             * The level answered goes to `leaveItem`; zero is no context, and
             * the DC is then as it was.
             *
             * @param {number} hdc @param {{ x: number, y: number }} corner
             * @param {{ cx: number, cy: number }} size
             * @returns {number}
             */
            enterItem: (hdc, corner, size)=>{
                const saved = aliased.SaveDC.handler([hdc]);
                if (saved !== 0)
                {
                    aliased.OffsetViewportOrgEx.handler([hdc, corner.x, corner.y, 0]);
                    aliased.IntersectClipRect.handler([hdc, 0, 0, size.cx, size.cy]);
                }
                return saved;
            },
            /** @param {number} hdc @param {number} saved  What `enterItem` answered. */
            leaveItem: (hdc, saved)=>{
                if (saved !== 0)
                {
                    aliased.RestoreDC.handler([hdc, saved]);
                }
            },

            /**
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @param {number} color  A COLORREF.
             */
            fill: (hdc, rect, color)=>{
                metafiles.drawn.fill(hdc, rect, solidBrush(color));
                return drawing.bound(hdc)?.fillRect(hdc >>> 0, rect, solidBrush(color)) === true;
            },

            /**
             * A fill of the window manager's own background: the screen's
             * desktop colour, laid down before any window is on it.
             *
             * Painted and not shown. A draw the program makes is a frame, and
             * a draw the manager makes of its own background is not: showing
             * it handed a display a blank screen as if it were the program's
             * first frame, which is the frame a launcher stops waiting on.
             *
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @param {number} color  A COLORREF.
             */
            fillBackground: (hdc, rect, color)=>
                drawing.bound(hdc, false)?.fillRect(hdc >>> 0, rect, solidBrush(color)) === true,

            /**
             * The desktop's picture where `area` is, the whole picture scaled
             * to the screen: the background a wallpaper gives the desktop,
             * laid down as the desktop colour is -- painted and not shown by
             * itself. Drawn whole under a clip to the area, so the pieces of a
             * desktop uncovered at different times meet without a seam.
             *
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }[]} area
             * @param {{ width: number, height: number, bits: Uint8Array }} picture
             *        32 bits a pixel, top row first, each B, G, R and a byte unused.
             * @param {{ width: number, height: number }} display  The screen's size.
             */
            wallpaper: (hdc, area, picture, display)=>{
                const interfaces = drawing.bound(hdc, false);
                const bytes = picture.width * picture.height * 4;
                if (!interfaces?.stretchDIBits || picture.bits.length < bytes)
                {
                    return false;
                }
                drawing.setVisible(hdc, area);
                interfaces.stretchDIBits(hdc >>> 0, {
                    xDest: 0, yDest: 0, destWidth: display.width, destHeight: display.height,
                    xSrc: 0, ySrc: 0, srcWidth: picture.width, srcHeight: picture.height,
                    image: {
                        header: {
                            size: 40, width: picture.width, height: -picture.height, planes: 1,
                            bitCount: 32, compression: 0, sizeImage: bytes, clrUsed: 0,
                        },
                        bits: picture.bits,
                    },
                    rop: 0x00cc0020,
                });
                return true;
            },

            /**
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @param {number} brush  A brush handle the program owns.
             */
            fillWith: (hdc, rect, brush)=>{
                // No brush is the one the DC has selected (FillRect with NULL).
                const used = (brush >>> 0) !== 0 ? brush >>> 0 : dcOf(hdc)?.brush ?? 0;
                metafiles.drawn.fill(hdc, rect, used);
                return drawing.bound(hdc)?.fillRect(hdc >>> 0, rect, used) === true;
            },

            /**
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @param {number} brush
             */
            frame: (hdc, rect, brush)=>{
                metafiles.drawn.frame(hdc, rect, brush >>> 0);
                return drawing.bound(hdc)?.frameRect(hdc >>> 0, rect, brush >>> 0) === true;
            },

            /**
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @param {boolean} [halftone]  Every other pixel, as the gray brush inverts.
             */
            invert: (hdc, rect, halftone = false)=>{
                metafiles.drawn.invert(hdc, rect);
                return drawing.bound(hdc)?.invertRect(hdc >>> 0, rect, halftone) === true;
            },

            /**
             * Inverts by a bitmap at a point, each of its pixels exclusive-or'd in: a
             * monochrome one's black changes nothing and its white inverts. A caret's.
             *
             * @param {number} hdc @param {number} x @param {number} y @param {number} bitmap
             */
            invertBy: (hdc, x, y, bitmap)=>{
                const record = drawing.bound(hdc) ? objects.get(bitmap >>> 0) : null;
                if (record?.type !== 'bitmap')
                {
                    return false;
                }
                /** @param {string} name @param {...number} args */
                const call = (name, ...args)=>(/** @type {any} */ (aliased))[name].handler(args);
                const memory = call('CreateCompatibleDC', hdc);
                const previous = call('SelectObject', memory, bitmap);
                const saved = call('SaveDC', hdc);
                call('SetTextColor', hdc, 0x000000);
                call('SetBkColor', hdc, 0xffffff);
                call('BitBlt', hdc, x, y, record.attributes.width,
                    record.attributes.height, memory, 0, 0, SRCINVERT);
                call('RestoreDC', hdc, saved);
                call('SelectObject', memory, previous);
                call('DeleteDC', memory);
                return true;
            },

            /**
             * What the context draws in, device coordinates, as pieces: its
             * window's visible part, meta region and clip together.
             *
             * @param {number} hdc
             */
            area: hdc=>drawing.drawnArea(hdc),

            /**
             * The pixels of a rectangle moved by dx, dy within the context,
             * only what lands inside `clip` changing: what ScrollDC and
             * ScrollWindowEx do. Through a copy of their own, the two areas
             * overlapping.
             *
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @param {number} dx @param {number} dy
             * @param {{ left: number, top: number, right: number, bottom: number }} clip
             */
            scroll: (hdc, rect, dx, dy, clip)=>{
                const width = rect.right - rect.left;
                const height = rect.bottom - rect.top;
                if (width <= 0 || height <= 0 || !drawing.bound(hdc))
                {
                    return false;
                }
                /** @param {string} name @param {...number} args */
                const call = (name, ...args)=>(/** @type {any} */ (aliased))[name].handler(args);
                const memory = call('CreateCompatibleDC', hdc);
                const bitmap = call('CreateCompatibleBitmap', hdc, width, height);
                const previous = call('SelectObject', memory, bitmap);
                call('BitBlt', memory, 0, 0, width, height, hdc, rect.left, rect.top, SRCCOPY);
                const saved = call('SaveDC', hdc);
                call('IntersectClipRect', hdc, clip.left, clip.top, clip.right, clip.bottom);
                call('BitBlt', hdc, rect.left + dx, rect.top + dy, width, height, memory, 0, 0,
                    SRCCOPY);
                call('RestoreDC', hdc, saved);
                call('SelectObject', memory, previous);
                call('DeleteObject', bitmap);
                call('DeleteDC', memory);
                return true;
            },

            /**
             * A copy of a rectangle of the context's pixels, kept for `paste`
             * until `drop`: a dragged window's picture.
             *
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }} rect
             * @returns {{ memory: number, bitmap: number, previous: number, width: number,
             *     height: number } | null}
             */
            snapshot: (hdc, rect)=>{
                const width = rect.right - rect.left;
                const height = rect.bottom - rect.top;
                if (width <= 0 || height <= 0 || !drawing.bound(hdc))
                {
                    return null;
                }
                /** @param {string} name @param {...number} args */
                const call = (name, ...args)=>(/** @type {any} */ (aliased))[name].handler(args);
                const memory = call('CreateCompatibleDC', hdc);
                const bitmap = call('CreateCompatibleBitmap', hdc, width, height);
                const previous = call('SelectObject', memory, bitmap);
                call('BitBlt', memory, 0, 0, width, height, hdc, rect.left, rect.top, SRCCOPY);
                return { memory, bitmap, previous, width, height };
            },

            /**
             * A snapshot drawn with its corner at x, y, inside the context's clip.
             *
             * @param {number} hdc @param {any} shot @param {number} x @param {number} y
             */
            paste: (hdc, shot, x, y)=>{
                if (!shot || !drawing.bound(hdc))
                {
                    return false;
                }
                (/** @type {any} */ (aliased)).BitBlt.handler([hdc, x, y, shot.width, shot.height,
                    shot.memory, 0, 0, SRCCOPY]);
                return true;
            },

            /** A snapshot let go. @param {any} shot */
            drop: shot=>{
                if (!shot)
                {
                    return;
                }
                /** @param {string} name @param {...number} args */
                const call = (name, ...args)=>(/** @type {any} */ (aliased))[name].handler(args);
                call('SelectObject', shot.memory, shot.previous);
                call('DeleteObject', shot.bitmap);
                call('DeleteDC', shot.memory);
            },

            /**
             * The part of its window a context may draw in, in its own
             * coordinates: what is on the screen and under no other window,
             * cut to a paint's update area. A clip the program selects is
             * drawn under it, and selecting none does not widen it.
             *
             * @param {number} hdc
             * @param {{ left: number, top: number, right: number, bottom: number }[]} area
             */
            clip: (hdc, area)=>drawing.setVisible(hdc, area),

            /** The colour a context draws text in. @param {number} hdc */
            textColor: hdc=>(dcOf(hdc)?.textColor ?? 0) >>> 0,

            /**
             * Whether a context's text is drawn over its background colour,
             * OPAQUE, or over what is there, TRANSPARENT: what a parent left
             * with SetBkMode on WM_CTLCOLOR*. A new context's is OPAQUE.
             *
             * @param {number} hdc
             */
            bkMode: hdc=>dcOf(hdc)?.bkMode ?? OPAQUE,

            /** The colour a context's text is drawn over. @param {number} hdc */
            bkColor: hdc=>(dcOf(hdc)?.bkColor ?? WHITE) >>> 0,

            /**
             * The colours the default procedure gives a control's context,
             * as SetTextColor and SetBkColor would: each answers the colour
             * it replaced.
             *
             * @param {number} hdc @param {number} color
             */
            setTextColor: (hdc, color)=>table.SetTextColor.handler([hdc, color]),

            /** @param {number} hdc @param {number} color */
            setBkColor: (hdc, color)=>table.SetBkColor.handler([hdc, color]),

            /**
             * Text at a point, over whatever is there, clipped to a rectangle
             * when one is given. The context's own colour and mode are put
             * back afterwards: this is the window manager drawing, not the
             * program changing its context. A program's own DrawText keeps
             * the mode the program set.
             *
             * @param {number} hdc @param {number} x @param {number} y @param {string} text
             * @param {{ color?: number, clip?: { left: number, top: number,
             *     right: number, bottom: number } | null, transparent?: boolean }} [options]
             */
            text(hdc, x, y, text, options = {}){
                const dc = dcOf(hdc);
                const interfaces = drawing.bound(hdc);
                if (!dc || !interfaces)
                {
                    return false;
                }
                metafiles.drawn.text(hdc, x, y, text, options);
                const { textColor, bkMode, textAlign } = dc;
                dc.textColor = (options.color ?? dc.textColor) >>> 0;
                dc.bkMode = options.transparent === false ? bkMode : TRANSPARENT;
                dc.textAlign = 0;
                interfaces.setTextAlign(hdc >>> 0, 0);
                const drawn = interfaces.extTextOutA(hdc >>> 0, x | 0, y | 0,
                    options.clip ? ETO_CLIPPED : 0, options.clip ?? null, text,
                    spacedAdvances(dc, text) ?? undefined);
                dc.textColor = textColor;
                dc.bkMode = bkMode;
                dc.textAlign = textAlign;
                interfaces.setTextAlign(hdc >>> 0, textAlign);
                return drawn;
            },

            /**
             * Whether a handle is a device context at all: a call handed
             * anything else answers before it reads its other arguments.
             *
             * @param {number} hdc
             */
            isContext: (/** @type {number} */ hdc)=>dcOf(hdc) !== null,

            /**
             * Narrows a context's clip to a rectangle for as long as a
             * control paints in it, as Windows' static and button controls
             * do around WM_CTLCOLOR*: the parent sees a clip selected
             * (GetClipRgn answers 1). Answers what `unclip` takes to put the
             * clip back, or 0 for a handle that is no context.
             *
             * @param {number} hdc @param {{ left: number, top: number, right: number,
             *     bottom: number }} rect
             */
            clipTo: (/** @type {number} */ hdc, /** @type {any} */ rect)=>{
                const saved = table.SaveDC.handler([hdc]) | 0;
                if (saved !== 0)
                {
                    table.IntersectClipRect.handler([hdc, rect.left, rect.top, rect.right,
                        rect.bottom]);
                }
                return saved;
            },
            /** @param {number} hdc @param {number} saved */
            unclip: (/** @type {number} */ hdc, /** @type {number} */ saved)=>{
                if (saved !== 0)
                {
                    table.RestoreDC.handler([hdc, saved]);
                }
            },

            /**
             * The context's font's average character width, as
             * GdiGetCharDimensions answers it: an edit's EC_USEFONTINFO
             * margins are half of it.
             *
             * @param {number} hdc
             */
            averageWidth: (/** @type {number} */ hdc)=>averageWidthOf(dcOf(hdc) ?? { font: 0 }),

            /**
             * How much room a string takes in the context's font, with the
             * font's line height, ascent and average character width
             * (TEXTMETRIC's tmAveCharWidth).
             *
             * @param {number} hdc @param {string} text
             * @returns {{ width: number, height: number, ascent: number, average: number }}
             */
            measure(hdc, text){
                const dc = dcOf(hdc) ?? { font: 0 };
                const metrics = currentMetrics(dc);
                return { width: extentOf(dc, text), height: metrics.height,
                    ascent: metrics.ascent, average: metrics.aveCharWidth };
            },

            /**
             * The character cell dialogs are laid out against: the system
             * font's average width and height, as the font engine measures
             * them. Null without an engine, when the layout keeps the cell
             * its estimate was made for.
             *
             * @returns {{ width: number, height: number } | null}
             */
            baseUnits: ()=>fontUnitsOf(stockObject(SYSTEM_FONT)),

            /**
             * The character cell a dialog set in a font is laid out
             * against. Null without an engine or for a handle that is not a
             * font.
             *
             * @param {number} handle
             */
            fontUnits: handle=>fontUnitsOf(handle),

            /**
             * A font of the window manager's own -- a dialog's -- from the
             * point size and face a template names: the point size becomes
             * a character height at the display's logical resolution.
             *
             * @param {{ pointSize: number, faceName: string, weight: number,
             *     italic: number, charSet: number }} fields
             * @returns {number} the handle
             */
            createFont: fields=>objects.create('font', logFont({
                height: -Math.round(fields.pointSize * LOGICAL_DPI / POINTS_PER_INCH),
                weight: fields.weight | 0,
                italic: fields.italic & 0xff,
                charSet: fields.charSet & 0xff,
                faceName: fields.faceName,
            })),

            /** @param {number} handle */
            deleteFont: handle=>table.DeleteObject.handler([handle]) === 1,

            /**
             * Selects a font into a context, as a control does before it
             * paints in the font it was given.
             *
             * @param {number} hdc @param {number} font
             */
            selectFont(hdc, font){
                const dc = dcOf(hdc);
                return dc ? select(dc, font >>> 0) !== 0 : false;
            },

            /**
             * A decoded icon -- blue, green, red, alpha, a pixel -- drawn at a
             * point at the size asked for, its transparent pixels leaving what
             * is under them.
             *
             * @param {number} hdc @param {number} x @param {number} y
             * @param {{ width: number, height: number, bgra: Uint8Array }} picture
             * @param {number} [width] @param {number} [height]
             */
            picture: (hdc, x, y, picture, width, height)=>
                drawing.bound(hdc)?.drawPicture(hdc >>> 0, x | 0, y | 0, picture, width, height)
                    === true,

            /**
             * A rectangle of one context copied into another, as BitBlt
             * copies it with SRCCOPY: a layered window's picture from the
             * context UpdateLayeredWindow is handed.
             *
             * @param {number} hdc @param {number} x @param {number} y
             * @param {number} width @param {number} height
             * @param {number} source @param {number} sourceX @param {number} sourceY
             */
            copy: (hdc, x, y, width, height, source, sourceX, sourceY)=>table.BitBlt.handler(
                [hdc >>> 0, x | 0, y | 0, width | 0, height | 0, source >>> 0, sourceX | 0,
                    sourceY | 0, SRCCOPY]) !== 0,

            /**
             * A bitmap the program owns, drawn at a point -- stretched to a
             * size when one is given -- or nothing when it has no pixels this
             * layer can reach.
             *
             * @param {number} hdc @param {number} x @param {number} y @param {number} bitmap
             * @param {number} [width] @param {number} [height]
             */
            bitmap(hdc, x, y, bitmap, width, height){
                const record = objects.get(bitmap);
                const shape = record?.type === 'bitmap' ? record.attributes : null;
                if (!shape || (!shape.bits && !shape.pixels))
                {
                    return false;
                }
                const w = width ?? shape.width;
                const h = height ?? shape.height;
                return lend(bitmap, source=>(w === shape.width && h === shape.height
                    ? table.BitBlt.handler([hdc >>> 0, x | 0, y | 0,
                        shape.width | 0, shape.height | 0, source, 0, 0, SRCCOPY])
                    : table.StretchBlt.handler([hdc >>> 0, x | 0, y | 0, w | 0, h | 0, source, 0,
                        0, shape.width | 0, shape.height | 0, SRCCOPY])) === 1);
            },

            /**
             * A bitmap's size and the colour of its top-left pixel, or null for
             * a handle that is no bitmap with pixels: what a static control
             * centring one fills the rest of itself with.
             *
             * @param {number} bitmap
             * @returns {{ width: number, height: number, corner: number } | null}
             */
            bitmapShape(bitmap){
                const record = objects.get(bitmap);
                const shape = record?.type === 'bitmap' ? record.attributes : null;
                if (!shape || (!shape.bits && !shape.pixels))
                {
                    return null;
                }
                const corner = lend(bitmap, source=>table.GetPixel.handler([source, 0, 0]));
                return { width: shape.width | 0, height: Math.abs(shape.height | 0),
                    corner: corner >>> 0 };
            },
        },

        /**
         * A device context over memory somebody else owns.
         *
         * This is how a drawing surface that is not GDI's own becomes something
         * GDI can draw into: the caller says where the pixels are in guest
         * memory and how they are laid out, and gets back a memory DC whose
         * selected bitmap addresses exactly those bytes. Every subsequent draw
         * lands in the caller's surface rather than in a copy of it -- which is
         * the whole point, because a program gets a DC on a surface, draws with
         * GDI, and expects to see the result when it presents.
         *
         * The rows are as far apart as the surface says, whatever GDI would
         * have padded them to: a DirectDraw surface's pitch is its own, and an
         * eight-bit surface 622 pixels wide has rows 622 bytes apart. Refusing
         * one whose pitch is not a DIB's left GetDC answering with no DC.
         *
         * @param {{ width: number, height: number, pitch: number,
         *           bitCount: number, bits: number, palette?: number[] | null,
         *           format?: string, sizeImage?: number, compression?: number,
         *           bitfields?: number[] }} attributes  `sizeImage`: what GetObject says
         *     the image's size is, where it is not its rows'; `compression` and
         *     `bitfields`: what it says the section is laid out as (a 16-bit
         *     Direct3D 9 surface is BI_BITFIELDS with its masks)
         * @returns {number} A device context handle, or zero.
         */
        createSurfaceDc(attributes){
            const { width, height, pitch, bitCount, bits, palette, format, sizeImage, compression,
                bitfields } = attributes;
            // An indexed surface without its palette has no colours at all, and
            // a drawing routine given one would have to invent them. The three
            // depths are what a surface of this era actually is.
            if (!(width > 0) || !(height > 0) || (bits >>> 0) === 0
                || !SURFACE_DC_DEPTHS.has(bitCount)
                || (bitCount === 8 && !palette)
                || !(pitch >= Math.ceil(width * bitCount / 8)))
            {
                return 0;
            }
            const dc = createContext(0, 'memory');
            dc.defaultBitmap = objects.create('bitmap', {
                width,
                height,
                planes: 1,
                bitCount,
                // Top-down, because a surface's first row is its top one.
                // A DIB counted the other way would draw the image inverted.
                topDown: true,
                bits: bits >>> 0,
                section: bits >>> 0,
                pitch,
                palette,
                format,
                ...(sizeImage === undefined ? {} : { sizeImage }),
                ...(compression === undefined ? {} : { compression }),
                ...(bitfields === undefined ? {} : { bitfields }),
            });
            select(dc, dc.defaultBitmap);
            return dc.hdc;
        },

        /** @param {number} handle */
        deleteSurfaceDc(handle){
            return table.DeleteDC.handler([handle]) === 1;
        },

        /**
         * The DC of an OpenGL pbuffer (WGL_ARB_pbuffer): a drawable of its own
         * size that no window shows and OpenGL draws on the device. GDI sees
         * a memory DC with nothing selected, which draws nowhere.
         *
         * @param {number} width @param {number} height
         * @returns {number} the DC
         */
        createPbufferDc(width, height){
            const dc = createContext(0, 'memory');
            dc.pbuffer = { key: `pbuffer:${dc.hdc}`, window: 0, width, height, memory: false };
            return dc.hdc;
        },

        /**
         * Borrow the live drawable read-only for this call. A window owns
         * its pixel format across DCs. A bitmap or pbuffer DC names itself.
         * @param {number} hdc
         * @returns {{ key: string, window: number, width: number, height: number,
         *     memory: boolean } | null}
         */
        describeDrawable(hdc){
            const dc = dcOf(hdc);
            if (!dc)
            {
                return null;
            }
            if (dc.pbuffer)
            {
                return dc.pbuffer;
            }
            if (dc.window)
            {
                // A window can have moved since the last paint, or had none.
                host.windowContextCurrent?.(hdc >>> 0);
            }
            dc.key ??= dc.window ? `window:${dc.window}` : `dc:${dc.hdc}`;
            return dc;
        },

        /**
         * The bitmap a memory DC has selected, and its pixels as a surface
         * (`graphics/gdi/surface.js`): what OPENGL32's generic renderer copies
         * its colour buffer into, and reads it from. Null for any other DC, or
         * a bitmap with no pixels to address.
         *
         * @param {number} hdc
         * @returns {{ bitmap: number, surface: any } | null}
         */
        bitmapSurface(hdc){
            const dc = contexts.get(hdc >>> 0);
            if (!dc || dc.kind !== 'memory')
            {
                return null;
            }
            const surface = host.graphics?.surfaceFor?.(dc, surfaceOf(dc)) ?? null;
            return surface ? { bitmap: dc.bitmap, surface } : null;
        },
    };
}
