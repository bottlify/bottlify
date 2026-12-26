/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
import { byteAt, guestInput } from './byte-input.js';
import { ThreadValues } from '../common/thread-values.js';
import { UI_LANGUAGE } from '../../loader/internal/resources.js';
import { createRefusals } from '../common/refusal.js';
import { verLanguageName } from './languages.js';
import { STATUS } from '../ntdll/status.js';
import { decodeUtf7, encodeUtf7 } from './utf7.js';
import { textFromUtf8, utf8FromUnits } from './utf8.js';
import { bestFit, codePages } from './codepages.js';
import { ALTERNATE_SORTS, LOCALES, lcidOfName, localeByLcid, localeByName } from './locales.js';
import { renderDate, renderTime } from './datetime-format.js';
import { forwarded, wholeAddress } from '../common/pointers.js';
import { compareAscii, compareText, isSymbol, sortKey } from './collation.js';
import { isStringType, stringTypes } from './string-types.js';
import { LCMAP_LINGUISTIC_CASING, LCMAP_SORTKEY, LCMAP_TITLECASE, mapText, validMapFlags }
    from './lcmap.js';
import { DAYS, GENITIVE, HEX_TYPES, LCTYPE, MONTHS, isNumberType, localeValues }
    from './locale-data.js';
import { bytesOfUnits } from '../common/utf16.js';
import { downcaseUnit, foldName, upcaseUnit } from '../../../system/text.js';

/**
 * Code pages and the string conversions built on them.
 *
 * A C runtime asks these before main runs, to find out what a byte means. The
 * answer chosen here is Windows-1252 for the ANSI page and 437 for the OEM one:
 * one byte per character, every byte defined, which is what a program compiled
 * for a Western Windows was linked against.
 *
 * Two conventions run through every function here and are the whole difficulty.
 * A source length of -1 means "the string is NUL-terminated, and the terminator
 * is part of what you convert and part of what you count". A destination size of
 * zero means "do not write anything; tell me how much room you need". A runtime
 * uses both on the same call pair -- measure, allocate, convert -- so getting
 * either wrong produces a buffer that is exactly one character short, which is
 * the kind of fault that lands somewhere else entirely.
 */

/** The locales by name, as EnumSystemLocalesEx hands them out. */
const BY_NAME_ORDER = Object.freeze([...LOCALES].sort((left, right)=>{
    const [a, b] = [left.name.toLowerCase(), right.name.toLowerCase()];
    return a < b ? -1 : a > b ? 1 : 0;
}));

/** GetUserGeoID's class of a country, and the United States' number among them. */
const GEOCLASS_NATION = 16;
const GEOID_UNITED_STATES = 244;

/** The pages this build understands. CP_ACP and CP_OEMCP are selectors, not pages. */
const CP_ACP = 0;
const CP_OEMCP = 1;
const CP_THREAD_ACP = 3;
const CP_UTF8 = 65001;
const CP_WINDOWS_1252 = 1252;
const CP_OEM_437 = 437;

/** What GetACP and GetOEMCP answer. */
const ANSI_CODE_PAGE = CP_WINDOWS_1252;
const OEM_CODE_PAGE = CP_OEM_437;

/** Error codes this file can produce. */
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** The longest locale name, its terminator counted (winnls.h). */
const LOCALE_NAME_MAX_LENGTH = 85;
const ERROR_INVALID_FLAGS = 1004;
/** IsValidLanguageGroup: the group installed, or one Windows knows; and the first and last group. */
const LGRPID_INSTALLED = 1;
const LGRPID_SUPPORTED = 2;
const LGRPID_WESTERN_EUROPE = 1;
const LGRPID_ARMENIAN = 17;
/** UTF-7 and the symbol page, which take no default character. */
const CP_UTF7 = 65000;
const CP_SYMBOL = 42;
/** MB_PRECOMPOSED, MB_COMPOSITE, MB_USEGLYPHCHARS, MB_ERR_INVALID_CHARS; no other bit. */
const MB_FLAGS = 0x0f;
/**
 * WC_DISCARDNS, WC_SEPCHARS, WC_DEFAULTCHAR, WC_ERR_INVALID_CHARS,
 * WC_COMPOSITECHECK, WC_NO_BEST_FIT_CHARS: any other bit is refused.
 */
const WC_FLAGS = 0x6f0;
/** Half a surrogate pair fails the call instead of becoming U+FFFD. */
const WC_ERR_INVALID_CHARS = 0x80;
const WC_NO_BEST_FIT_CHARS = 0x400;
const ERROR_NO_UNICODE_TRANSLATION = 1113;
const ERROR_GEN_FAILURE = 31;

/** How the preferred-UI-language calls name a language, and which they list (winnls.h). */
const MUI_LANGUAGE_ID = 0x04;
const MUI_LANGUAGE_NAME = 0x08;
const MUI_UI_FALLBACK = 0x30;
const MUI_THREAD_LANGUAGES = 0x40;
const MUI_MACHINE_LANGUAGE_SETTINGS = 0x400;
/** The filters GetThreadPreferredUILanguages takes and nothing here filters out. */
const MUI_FILTERS = 0x001 | 0x100 | 0x200;
/** A thread keeps this many of the languages it names, as Windows does. */
const THREAD_LANGUAGE_LIMIT = 5;

/** MultiByteToWideChar's flag that turns a malformed sequence into a failure. */
const MB_ERR_INVALID_CHARS = 0x8;

/** sizeof(CPINFO): MaxCharSize, DefaultChar[2], LeadByte[12]. */
const CPINFO_SIZE = 18;

/**
 * The sixteen positions where Windows-1252 is not Latin-1.
 *
 * Latin-1 leaves 0x80..0x9f as control characters; Windows put punctuation and
 * a handful of letters there, and text from that era is full of them. A zero
 * here means the position is genuinely undefined in the page.
 */
const CP1252_HIGH = [
    0x20ac, 0x0000, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x0000, 0x017d, 0x0000,
    0x0000, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x0000, 0x017e, 0x0178,
];

/**
 * Code page 437's upper half, which is nothing like Latin-1: accented letters,
 * box-drawing and mathematics, in the order IBM chose for the PC.
 */
const CP437_HIGH = [
    0x00c7, 0x00fc, 0x00e9, 0x00e2, 0x00e4, 0x00e0, 0x00e5, 0x00e7,
    0x00ea, 0x00eb, 0x00e8, 0x00ef, 0x00ee, 0x00ec, 0x00c4, 0x00c5,
    0x00c9, 0x00e6, 0x00c6, 0x00f4, 0x00f6, 0x00f2, 0x00fb, 0x00f9,
    0x00ff, 0x00d6, 0x00dc, 0x00a2, 0x00a3, 0x00a5, 0x20a7, 0x0192,
    0x00e1, 0x00ed, 0x00f3, 0x00fa, 0x00f1, 0x00d1, 0x00aa, 0x00ba,
    0x00bf, 0x2310, 0x00ac, 0x00bd, 0x00bc, 0x00a1, 0x00ab, 0x00bb,
    0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556,
    0x2555, 0x2563, 0x2551, 0x2557, 0x255d, 0x255c, 0x255b, 0x2510,
    0x2514, 0x2534, 0x252c, 0x251c, 0x2500, 0x253c, 0x255e, 0x255f,
    0x255a, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256c, 0x2567,
    0x2568, 0x2564, 0x2565, 0x2559, 0x2558, 0x2552, 0x2553, 0x256b,
    0x256a, 0x2518, 0x250c, 0x2588, 0x2584, 0x258c, 0x2590, 0x2580,
    0x03b1, 0x00df, 0x0393, 0x03c0, 0x03a3, 0x03c3, 0x00b5, 0x03c4,
    0x03a6, 0x0398, 0x03a9, 0x03b4, 0x221e, 0x03c6, 0x03b5, 0x2229,
    0x2261, 0x00b1, 0x2265, 0x2264, 0x2320, 0x2321, 0x00f7, 0x2248,
    0x00b0, 0x2219, 0x00b7, 0x221a, 0x207f, 0x00b2, 0x25a0, 0x00a0,
];

/**
 * The one locale, and the two selectors that also name it.
 *
 * 0x0409 is English (United States), which is the locale the code pages above
 * describe. A build claiming a locale whose code page it does not carry would
 * convert text one way and format it another.
 */
export const LANGID_EN_US = 0x0409;
const LCID_EN_US = 0x0409;
/** EnumSystemLocales' flag for the alternate sort orders alone. */
const LCID_ALTERNATE_SORTS = 0x4;
const LOCALE_INVARIANT = 0x007F;
const LOCALE_USER_DEFAULT = 0x0400;
const LOCALE_SYSTEM_DEFAULT = 0x0800;

/** Asks for the system value rather than one a user overrode. There is no user. */
const LOCALE_NOUSEROVERRIDE = 0x80000000;
/** Converts with the ANSI page rather than the locale's; they are the same page here. */
const LOCALE_USE_CP_ACP = 0x40000000;
const LOCALE_RETURN_NUMBER = 0x20000000;
/** The month names as they stand after a day; English has no second form. */
const LOCALE_RETURN_GENITIVE_NAMES = 0x10000000;
const LOCALE_ALLOW_NEUTRAL_NAMES = 0x08000000;
const LOCALE_FLAGS = LOCALE_NOUSEROVERRIDE | LOCALE_USE_CP_ACP | LOCALE_RETURN_NUMBER
    | LOCALE_RETURN_GENITIVE_NAMES | LOCALE_ALLOW_NEUTRAL_NAMES;
const LOCALE_SMONTHNAME1 = 0x0038;
const LOCALE_SMONTHNAME13 = 0x100E;

/** CompareString's answers. Note that none of them is zero: zero is failure. */
const CSTR_LESS_THAN = 1;
const CSTR_GREATER_THAN = 3;

/** CompareString's flags: the NORM_, LINGUISTIC_ and SORT_ ones, and LOCALE_USE_CP_ACP. */
const SORT_DIGITSASNUMBERS = 0x00000008;
const COMPARE_FLAGS = 0x01 | 0x02 | 0x04 | SORT_DIGITSASNUMBERS | 0x10 | 0x20 | 0x1000
    | 0x10000 | 0x20000 | 0x08000000 | 0x40000000;

/** Which picture GetDateFormat uses when given none. */
const DATE_LONGDATE = 0x00000002;

const SHORT_DATE = 'M/d/yyyy';
const LONG_DATE = 'dddd, MMMM dd, yyyy';

/** The time formats EnumTimeFormats enumerates, the locale's own first. */
const TIME_FORMATS = ['h:mm:ss tt', 'hh:mm:ss tt', 'H:mm:ss', 'HH:mm:ss'];
/** And with TIME_NOSECONDS, the locale's short ones. */
const SHORT_TIME_FORMATS = ['h:mm tt', 'hh:mm tt', 'H:mm', 'HH:mm'];
/** EnumTimeFormatsW's one kind. */
const TIME_NOSECONDS = 0x00000002;
/**
 * The LCTYPEs only the wide GetLocaleInfo answers: the shortest day names,
 * the short time and the shortest time markers came after the ANSI form.
 */
const WIDE_ONLY_TYPES = [0x60, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x79, 0x7e, 0x7f];

/** And the date formats EnumDateFormats does, by kind, the locale's own first. */
const YEAR_MONTH = 'MMMM, yyyy';
const SHORT_DATE_FORMATS = [SHORT_DATE, 'M/d/yy', 'MM/dd/yy', 'MM/dd/yyyy', 'yy/MM/dd',
    'yyyy-MM-dd', 'dd-MMM-yy'];
const LONG_DATE_FORMATS = [LONG_DATE, 'MMMM dd, yyyy', 'dddd, dd MMMM, yyyy', 'dd MMMM, yyyy'];
const YEAR_MONTH_FORMATS = [YEAR_MONTH];

/** EnumDateFormats' kinds besides DATE_LONGDATE: DATE_SHORTDATE, DATE_YEARMONTH. */
const DATE_SHORTDATE = 0x00000001;
const DATE_YEARMONTH = 0x00000008;
const DATE_MONTHDAY = 0x00000080;
/** DATE_USE_ALT_CALENDAR, DATE_LTRREADING, DATE_RTLREADING, DATE_AUTOLAYOUT besides the kinds. */
const DATE_FLAGS = 0x01 | 0x02 | 0x04 | 0x08 | 0x10 | 0x20 | 0x40 | 0x80
    | 0x80000000 | 0x40000000;
/** TIME_NOMINUTESORSECONDS to TIME_FORCE24HOURFORMAT, and the two locale flags. */
const TIME_FLAGS = 0x0f | 0x80000000 | 0x40000000;

/**
 * How the integer digits are grouped, from the point leftwards: each size
 * in turn, a size of 0 an empty group, and the last one again and again when
 * `repeat` says so.
 *
 * @typedef {{ sizes: number[], repeat: boolean }} Grouping
 */

/**
 * The grouping a NUMBERFMT's number says: its decimal digits are the sizes,
 * the last repeated unless it is 0 (3 is 1,234,567; 32 is 12,34,567; 30 is
 * 1234,567).
 *
 * @param {number} grouping @returns {Grouping}
 */
const groupingOfNumber = grouping=>{
    const sizes = [...String(grouping >>> 0)].map(Number);
    const repeat = sizes[sizes.length - 1] !== 0;
    return repeatless({ sizes: repeat ? sizes : sizes.slice(0, -1), repeat });
};

/**
 * The grouping an SGROUPING string says: its sizes between semicolons, a
 * last 0 making the size before it repeat ("3;0" is 1,234,567, "3" is
 * 1234,567).
 *
 * @param {string} text @returns {Grouping}
 */
const groupingOfText = text=>{
    const sizes = text.split(';').map(part=>Number(part) || 0);
    const repeat = sizes.length > 1 && sizes[sizes.length - 1] === 0;
    return repeatless({ sizes: repeat ? sizes.slice(0, -1) : sizes, repeat });
};

/** A 0 repeated is no more groups at all. @param {Grouping} grouping @returns {Grouping} */
const repeatless = grouping=>(grouping.repeat && grouping.sizes[grouping.sizes.length - 1] === 0
    ? { sizes: grouping.sizes.slice(0, -1), repeat: false } : grouping);

/**
 * @typedef {Object} NumberPicture   A NUMBERFMT, read or defaulted.
 * @property {number} digits         Decimal places.
 * @property {number} leadingZero    Whether 0.5 is written with its zero.
 * @property {Grouping} grouping
 * @property {string} decimal
 * @property {string} thousand
 * @property {number} negativeOrder  Where the sign goes, 0..4 (0..15 for money).
 * @property {number} [positiveOrder] Where a currency symbol goes, 0..3.
 * @property {string} [symbol]       The currency's.
 */

/**
 * Where a currency symbol goes ($) around an amount (1), by PositiveOrder and
 * by NegativeOrder.
 */
const CURRENCY_POSITIVE = ['$1', '1$', '$ 1', '1 $'];
const CURRENCY_NEGATIVE = ['($1)', '-$1', '$-1', '$1-', '(1$)', '-1$', '1-$', '1$-',
    '-1 $', '-$ 1', '1 $-', '$ 1-', '$ -1', '1- $', '($ 1)', '(1 $)'];

/** GetCPInfoEx's names for the pages there are. */
const PAGE_NAMES = Object.freeze({
    1252: '1252  (ANSI - Latin I)',
    437: '437   (OEM - United States)',
    65001: '65001 (UTF-8)',
    65000: '65000 (UTF-7)',
});
/** Where CodePageName starts in CPINFOEXA and CPINFOEXW, and its characters. */
const CPINFOEX_NAME = 24;
const MAX_PATH = 260;

/** ERROR_CALL_NOT_IMPLEMENTED, for the one function here that is not. */
const ERROR_CALL_NOT_IMPLEMENTED = 120;

/** FoldString's mappings (winnls.h). */
const MAP_FOLDCZONE = 0x10;
const MAP_PRECOMPOSED = 0x20;
const MAP_COMPOSITE = 0x40;
const MAP_FOLDDIGITS = 0x80;
const MAP_EXPAND_LIGATURES = 0x2000;
const MAP_FLAGS = MAP_FOLDCZONE | MAP_PRECOMPOSED | MAP_COMPOSITE | MAP_FOLDDIGITS
    | MAP_EXPAND_LIGATURES;

/** What MAP_EXPAND_LIGATURES makes of each ligature Windows expands. */
const LIGATURES = new Map(Object.entries({
    'Æ': 'AE', 'Þ': 'TH', 'ß': 'ss', 'æ': 'ae', 'þ': 'th', '\u0132': 'IJ', '\u0133': 'ij',
    '\u0152': 'OE', '\u0153': 'oe', '\u01c4': 'D\u017d', '\u01c5': 'D\u017e', '\u01c6': 'd\u017e',
    '\u01c7': 'LJ', '\u01c8': 'Lj', '\u01c9': 'lj', '\u01ca': 'NJ', '\u01cb': 'Nj', '\u01cc': 'nj',
    '\u01e2': '\u0100\u0112', '\u01e3': '\u0101\u0113', '\u01f1': 'DZ', '\u01f2': 'Dz',
    '\u01f3': 'dz', '\u01fc': 'ÁÉ', '\u01fd': 'áé', '\u05f0': '\u05d5\u05d5',
    '\u05f1': '\u05d5\u05d9', '\u05f2': '\u05d9\u05d9', '\ufb00': 'ff', '\ufb01': 'fi',
    '\ufb02': 'fl', '\ufb03': 'ffi', '\ufb04': 'ffl', '\ufb05': '\u017ft', '\ufb06': 'st',
}));

/**
 * The digits MAP_FOLDDIGITS folds that are not decimal digits in Unicode's
 * sense -- superscripts, circled and bracketed forms and the like -- as
 * [first code point, its digit, the last digit of the run].
 */
const OTHER_DIGITS = [
    [0x00b2, 2, 3], [0x00b9, 1, 1], [0x2070, 0, 0], [0x2074, 4, 9], [0x2080, 0, 9],
    [0x2460, 1, 9], [0x2474, 1, 9], [0x2488, 1, 9], [0x24ea, 0, 0], [0x24f5, 1, 9],
    [0x24ff, 0, 0], [0x2776, 1, 9], [0x2780, 1, 9], [0x278a, 1, 9], [0x3007, 0, 0],
    [0x3021, 1, 9], [0x1369, 1, 9],
    // Past the basic plane: the Aegean numbers one to nine, Old Italic's one and five.
    [0x10107, 1, 9], [0x10320, 1, 1], [0x10321, 5, 5],
];

/**
 * The ASCII digit a character folds to, or null. A decimal digit's value is
 * its distance from the zero of its run: Unicode encodes every set of them
 * as ten in a row, 0 to 9.
 *
 * @param {number} code
 */
const digitOf = code=>{
    const isDecimal = (/** @type {number} */ at)=>/\p{Nd}/u.test(String.fromCodePoint(at));
    if (isDecimal(code))
    {
        let start = code;
        while (isDecimal(start - 1))
        {
            start--;
        }
        return (code - start) % 10;
    }
    const run = OTHER_DIGITS.find(([first, low, high])=>
        code >= first && code <= first + high - low);
    return run ? run[1] + code - run[0] : null;
};

/**
 * FoldString's mappings over a string: the ligatures expanded, the
 * compatibility zone folded (on Windows today a compatibility normalisation,
 * which composes too), the digits made ASCII, then composed or decomposed.
 *
 * @param {string} text @param {number} flags
 */
const fold = (text, flags)=>{
    let out = text;
    if ((flags & MAP_EXPAND_LIGATURES) !== 0)
    {
        out = [...out].map(character=>LIGATURES.get(character) ?? character).join('');
    }
    if ((flags & MAP_FOLDCZONE) !== 0)
    {
        out = out.normalize('NFKC');
    }
    if ((flags & MAP_FOLDDIGITS) !== 0)
    {
        out = [...out].map(character=>{
            const digit = digitOf(/** @type {number} */ (character.codePointAt(0)));
            return digit === null ? character : String(digit);
        }).join('');
    }
    if ((flags & MAP_PRECOMPOSED) !== 0)
    {
        out = out.normalize('NFC');
    }
    return (flags & MAP_COMPOSITE) !== 0 ? out.normalize('NFD') : out;
};

/** The pages this build can actually convert; IsValidCodePage answers from it. */
const KNOWN_PAGES = [CP_WINDOWS_1252, CP_OEM_437, CP_UTF8, CP_UTF7];

/**
 * The languages a preferred-UI-language list can name, by LANGID: the one this
 * machine has, so a list naming only others is refused as naming none.
 */
const LANGUAGE_NAMES = new Map([[UI_LANGUAGE, 'en-US']]);

/** LOCALE_CUSTOM_DEFAULT, LOCALE_CUSTOM_UNSPECIFIED, LOCALE_CUSTOM_UI_DEFAULT. */
const LOCALE_CUSTOM_DEFAULTS = [0x0c00, 0x1000, 0x1400];

/** The invariant locale's identity, LOCALE_INVARIANT's. */
const INVARIANT_LOCALE = Object.freeze({ lcid: LOCALE_INVARIANT, name: '', ansi: 1252, oem: 437,
    mac: 10000, neutral: false, specific: LOCALE_INVARIANT });

/** The machine's own locale. */
const MACHINE_LOCALE = /** @type {import('./locales.js').Locale} */ (localeByLcid(LCID_EN_US));

/**
 * Whether an LCID is one of the placeholders for the user's or the system's
 * locale: LOCALE_NEUTRAL among them, which Windows takes as the user's, as
 * ConvertDefaultLocale does. A C runtime asks GetLocaleInfoW(0, ...) to see
 * whether the wide functions work.
 *
 * @param {number} lcid
 */
const isDefault = lcid=>lcid === 0 || lcid === LOCALE_USER_DEFAULT
    || lcid === LOCALE_SYSTEM_DEFAULT || LOCALE_CUSTOM_DEFAULTS.includes(lcid);

/**
 * The locale an LCID names, as GetLocaleInfo and the formats read it: a
 * placeholder is the machine's, a language's neutral LCID its default
 * locale's, LOCALE_INVARIANT the invariant locale; null for an LCID no
 * locale has.
 *
 * @param {number} lcid
 * @returns {import('./locales.js').Locale | null}
 */
function localeOf(lcid){
    const asked = wholeAddress(lcid);
    if (asked === LOCALE_INVARIANT)
    {
        return INVARIANT_LOCALE;
    }
    if (isDefault(asked))
    {
        return MACHINE_LOCALE;
    }
    const found = localeByLcid(asked);
    return found === null || !found.neutral ? found : localeByLcid(found.specific);
}

/**
 * An LCID's locale name, or null for one no locale has: the defaults are
 * this machine's, the invariant locale's is empty, an alternate sort's is
 * its locale's with the sort after an underscore, and a language's neutral
 * LCID is that language -- alone when `neutral` allows it, else its default
 * locale.
 *
 * @param {number} locale @param {boolean} neutral
 */
function localeTagOf(locale, neutral){
    const asked = wholeAddress(locale);
    if (asked === LOCALE_INVARIANT)
    {
        return '';
    }
    if (isDefault(asked))
    {
        return MACHINE_LOCALE.name;
    }
    const sorted = ALTERNATE_SORTS.get(asked);
    if (sorted !== undefined)
    {
        return sorted;
    }
    const found = localeByLcid(asked);
    if (found === null)
    {
        return null;
    }
    return !found.neutral || neutral ? found.name : localeByLcid(found.specific)?.name ?? null;
}

/** CAL_RETURN_NUMBER, and the CALTYPEs that are numbers: ICALINTVALUE, ITWODIGITYEARMAX. */
const CAL_RETURN_NUMBER = 0x20000000;
const CALENDAR_NUMBERS = [1, 48];
const CAL_ITWODIGITYEARMAX = 48;

/**
 * The year a two-digit year stops before, by CALID, as Windows defaults it:
 * a Gregorian one's, then the Japanese and Taiwanese eras', the Korean
 * Tangun, Hijri, Thai Buddhist and Hebrew years', and Um al-Qura's.
 *
 * @type {ReadonlyMap<number, string>}
 */
const TWO_DIGIT_YEAR_MAX = new Map([
    [1, '2049'], [2, '2049'], [3, '99'], [4, '99'], [5, '4382'], [6, '1451'], [7, '2572'],
    [8, '5810'], [9, '2049'], [10, '2049'], [11, '2049'], [12, '2049'], [13, '2049'],
    [14, '2049'], [15, '2049'], [16, '2049'], [17, '2049'], [18, '2049'], [19, '2049'],
    [20, '2049'], [21, '2049'], [22, '2049'], [23, '1451'],
]);

/** The GEOTYPEs Windows XP answers. */
const GEO_NATION = 1;
const GEO_LATITUDE = 2;
const GEO_LONGITUDE = 3;
const GEO_ISO2 = 4;
const GEO_ISO3 = 5;
const GEO_RFC1766 = 6;
const GEO_LCID = 7;
const GEO_FRIENDLYNAME = 8;
const GEO_OFFICIALNAME = 9;
const GEO_TIMEZONES = 10;
const GEO_OFFICIALLANGUAGES = 11;

/**
 * The locations GetGeoInfo knows: the one GetUserGeoID says this machine is
 * in. Any other GEOID is answered as one Windows does not assign.
 *
 * @type {ReadonlyMap<number, { iso2: string, iso3: string, name: string, official: string }>}
 */
const GEO_LOCATIONS = new Map([[GEOID_UNITED_STATES, {
    iso2: 'US', iso3: 'USA', name: 'United States', official: 'United States of America',
}]]);

/** EnumCalendarInfo's calendars: every one, and the one this locale has. */
const ENUM_ALL_CALENDARS = 0xffffffff;
const CAL_GREGORIAN = 1;
/** CAL_NOUSEROVERRIDE, CAL_USE_CP_ACP and CAL_RETURN_NUMBER: how to answer, not what. */
const CAL_FLAGS = 0x80000000 | 0x40000000 | 0x20000000;

/**
 * The Gregorian calendar's answers by CALTYPE (winnls.h): its number and
 * name, its era -- A.D., the year as it stands -- its date pictures, its day
 * names, Monday first as CAL_SDAYNAME1 is, and month names, and the year a
 * two-digit year stops before.
 *
 * @type {Readonly<Record<number, string>>}
 */
const CALENDAR_INFO = Object.freeze({
    1: '1', 2: 'Gregorian Calendar', 3: '0', 4: 'A.D.', 5: SHORT_DATE, 6: LONG_DATE,
    47: YEAR_MONTH, 48: '2049', 56: 'MMMM d', 57: 'AD', 33: '', 46: '',
    ...Object.fromEntries([1, 2, 3, 4, 5, 6, 0].flatMap((day, at)=>[
        [7 + at, DAYS[day]], [14 + at, DAYS[day].slice(0, 3)], [49 + at, DAYS[day].slice(0, 2)],
    ])),
    ...Object.fromEntries(MONTHS.flatMap((month, at)=>[
        [21 + at, month], [34 + at, month.slice(0, 3)],
    ])),
});

/** The LCTYPEs SetLocaleInfo changes: the user's choices of format. */
const USER_SETTABLE = new Set(/** @type {number[]} */ ([
    LCTYPE.ICALENDARTYPE, LCTYPE.ICURRDIGITS, LCTYPE.ICURRENCY, LCTYPE.IDIGITS,
    LCTYPE.IDIGITSUBSTITUTION, LCTYPE.IFIRSTDAYOFWEEK, LCTYPE.IFIRSTWEEKOFYEAR, LCTYPE.ILZERO,
    LCTYPE.IMEASURE, LCTYPE.INEGCURR, LCTYPE.INEGNUMBER, LCTYPE.IPAPERSIZE, LCTYPE.ITIME,
    LCTYPE.S1159, LCTYPE.S2359, LCTYPE.SCURRENCY, LCTYPE.SDATE, LCTYPE.SDECIMAL,
    LCTYPE.SGROUPING, LCTYPE.SLIST, LCTYPE.SLONGDATE, LCTYPE.SMONDECIMALSEP,
    LCTYPE.SMONGROUPING, LCTYPE.SMONTHOUSANDSEP, LCTYPE.SNATIVEDIGITS, LCTYPE.SNEGATIVESIGN,
    LCTYPE.SPOSITIVESIGN, LCTYPE.SSHORTDATE, LCTYPE.SSHORTTIME, LCTYPE.STHOUSAND, LCTYPE.STIME,
    LCTYPE.STIMEFORMAT, LCTYPE.SYEARMONTH, LCTYPE.SINTLSYMBOL,
]));

/** The byte a character outside the page becomes. */
const DEFAULT_CHAR = 0x3f;

/** @param {number} page */
const resolvePage = page=>{
    const wanted = wholeAddress(page);
    // CP_THREAD_ACP where no thread's locale is at hand: the machine's.
    if (wanted === CP_ACP || wanted === CP_THREAD_ACP)
    {
        return ANSI_CODE_PAGE;
    }
    if (wanted === CP_OEMCP)
    {
        return OEM_CODE_PAGE;
    }
    return wanted;
};

/** The upper half of a single-byte page, or null when the page is not one. */
const highHalf = (/** @type {number} */ page)=>{
    switch (page)
    {
        case CP_WINDOWS_1252:
            return CP1252_HIGH;
        case CP_OEM_437:
            return CP437_HIGH;
        default:
            // An unknown page is treated as the ANSI one rather than refused.
            // A program that names a page we do not carry is better served with
            // readable text than with a failure it has no path for.
            return CP1252_HIGH;
    }
};

/**
 * Bytes of a single-byte page, decoded.
 *
 * @param {import('./byte-input.js').ByteInput} bytes @param {number} page
 */
const decodeSingleByte = (bytes, page)=>{
    const high = highHalf(page);
    let text = '';
    for (let at = 0; at < bytes.length; at++)
    {
        const byte = byteAt(bytes, at);
        text += String.fromCharCode(byte < 0x80 ? byte : high[byte - 0x80] || byte);
    }
    return text;
};

/**
 * A character's byte in a single-byte page, or -1 where it has none.
 *
 * @param {number} code @param {number[]} high
 */
const singleByteOf = (code, high)=>{
    if (code < 0x80)
    {
        return code;
    }
    const found = high.indexOf(code);
    if (found !== -1)
    {
        return 0x80 + found;
    }
    // A position the page leaves undefined decodes as its own code point,
    // and goes back as its own byte.
    if (code < 0x80 + high.length && high[code - 0x80] === 0)
    {
        return code;
    }
    // A table that stops short of the top of the page leaves the rest of
    // it Latin-1, exactly as decoding reads it: an accented letter is a
    // byte of its own there, not the default character.
    return code >= 0x80 + high.length && code <= 0xff ? code : -1;
};

/**
 * Text encoded into a single-byte page. Anything the page cannot hold becomes
 * the default character, which is what Windows does and what a caller asking
 * for lpUsedDefaultChar is trying to find out -- or, when `fit` allows it,
 * the page's letter it is an accented or compatibility form of.
 *
 * @param {string} text @param {number} page
 * @param {number} [substitute] The default character's byte.
 * @param {boolean} [fit]
 * @returns {{ bytes: Uint8Array, usedDefault: boolean, firstDefault: number }}
 */
const encodeSingleByte = (text, page, substitute = DEFAULT_CHAR, fit = false)=>{
    const bytes = new Uint8Array(text.length);
    const firstDefault = encodeSingleByteInto(text, page, bytes, 0, substitute, fit);
    return { bytes, usedDefault: firstDefault !== -1, firstDefault };
};

/**
 * @param {string} text @param {number} page @param {Uint8Array} bytes
 * @param {number} offset @param {number} substitute @param {boolean} fit
 * @param {number} [start] @param {number} [count]
 */
function encodeSingleByteInto(text, page, bytes, offset, substitute, fit,
    start = 0, count = text.length - start)
{
    const high = highHalf(page);
    let firstDefault = -1;
    for (let at = 0; at < count; at++)
    {
        const code = text.charCodeAt(start + at);
        let byte = code < 0x80 ? code : singleByteOf(code, high);
        if (byte === -1 && fit)
        {
            byte = bestFit(text[start + at], unit=>singleByteOf(unit, high)) ?? -1;
        }
        if (byte === -1)
        {
            byte = substitute;
            if (firstDefault === -1)
            {
                firstDefault = at;
            }
        }
        bytes[offset + at] = byte;
    }
    return firstDefault;
}

/**
 * Bytes of one single-byte page re-encoded in another, byte for byte: what
 * OemToChar and CharToOem do, and the same tables the code-page conversions
 * use, so the two agree on every character.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} to
 * @param {Uint8Array} [out]
 * @returns {Uint8Array}
 */
export function transcodeSingleByte(bytes, from, to, out = new Uint8Array(bytes.length)){
    const source = highHalf(from);
    const target = highHalf(to);
    for (let i = 0; i < bytes.length; i++)
    {
        const b = bytes[i];
        const converted = b < 128 ? b : singleByteOf(source[b - 128] || b, target);
        out[i] = converted === -1 ? DEFAULT_CHAR : converted;
    }
    return out;
}

/** The pages the OEM/ANSI conversions translate between, for their callers. */
export const OEM_PAGE = CP_OEM_437;
export const ANSI_PAGE = CP_WINDOWS_1252;

/**
 * Every ANSI or OEM page this machine converts by, the two of its own among them, in one form:
 * for a caller to whom a page is a number a program named.
 *
 * @param {import('../common/run-tables.js').RunTables} tables
 * @returns {(id: number) => Pick<import('./codepages.js').CodePage,
 *     'id' | 'maxCharSize' | 'isLead' | 'decode' | 'encode'> | null}
 */
export function carriedPages(tables){
    const beyond = codePages(tables);
    return id=>OWN_PAGES.get(id) ?? beyond(id);
}

/** The machine's two pages in that form. @param {number} id */
const ownPage = id=>({ id, maxCharSize: 1, isLead: ()=>false,
    decode: (/** @type {import('./byte-input.js').ByteInput} */ bytes)=>decodeSingleByte(bytes, id),
    encode: (/** @type {string} */ text, /** @type {number} */ flags)=>{
        const { bytes, firstDefault } = encodeSingleByte(text, id, DEFAULT_CHAR,
            (flags & WC_NO_BEST_FIT_CHARS) === 0);
        return { bytes, fit: (/** @type {number} */ room)=>room,
            usedDefault: (/** @type {number} */ written)=>
                firstDefault !== -1 && firstDefault < written };
    } });
const OWN_PAGES = new Map([ANSI_PAGE, OEM_PAGE].map(id=>[id, ownPage(id)]));

/**
 * Text in the ANSI page, as WideCharToMultiByte(CP_ACP) writes it: what a
 * wide call's string becomes when it reaches something that reads ANSI.
 *
 * @param {string} text
 */
export const encodeAnsi = text=>encodeSingleByte(text, ANSI_PAGE).bytes;

/**
 * Encode into a pre-sized stream, one byte per UTF-16 code unit.
 * @param {string} text @param {Uint8Array} bytes @param {number} offset
 * @param {number} [start] @param {number} [count]
 */
export function encodeAnsiInto(text, bytes, offset, start = 0, count = text.length - start){
    encodeSingleByteInto(text, ANSI_PAGE, bytes, offset, DEFAULT_CHAR, false, start, count);
}

/**
 * Write SBCS text from a counted source directly into the caller's byte stream.
 * @param {Pick<import('../../../system/port.js').Port, 'writeInto' | 'setBytes'>} guest
 * @param {number} address @param {string} text @param {number} count
 * @param {number} page @param {boolean} [terminated]
 */
export function writeSingleByte(guest, address, text, count, page, terminated = false){
    writeRecords(guest, address, count + Number(terminated), (part, offset)=>{
        const size = Math.min(count - offset, part.length);
        encodeSingleByteInto(text, page, part, 0, DEFAULT_CHAR, false, offset, size);
        if (size < part.length)
        {
            part[size] = 0;
        }
    });
}

/**
 * Bytes of the ANSI page as text, as MultiByteToWideChar(CP_ACP) reads them.
 *
 * @param {Uint8Array} bytes
 */
export const decodeAnsi = bytes=>decodeSingleByte(bytes, ANSI_PAGE);

/** Bytes of the OEM page as text, as MultiByteToWideChar(CP_OEMCP) reads them. @param {Uint8Array} bytes */
export const decodeOem = bytes=>decodeSingleByte(bytes, OEM_PAGE);

/** Text in the OEM page, as WideCharToMultiByte(CP_OEMCP) writes it. @param {string} text */
export const encodeOem = text=>encodeSingleByte(text, OEM_PAGE).bytes;

/**
 * Text in the OEM page as CharToOem writes it: WideCharToMultiByte(CP_OEMCP)
 * with its best fits and '_', not '?', where the page has nothing close.
 *
 * @param {string} text
 */
export const charToOem = text=>encodeSingleByte(text, OEM_PAGE, 0x5f, true).bytes;

/** Read backwards so the source can be the first half of the result.
 * @param {Uint8Array} bytes @param {Uint8Array} out
 */
export function oemToWideInto(bytes, out){
    const high = highHalf(OEM_PAGE);
    for (let i = bytes.length - 1; i >= 0; i--)
    {
        const b = bytes[i];
        const code = b < 128 ? b : high[b - 128] || b;
        out[2 * i] = code;
        out[2 * i + 1] = code >>> 8;
    }
}

/** CharToOem's best fits, reading even unaligned UTF-16LE.
 * @param {import('../../../system/port.js').GuestFields} view
 * @param {number} first @param {Uint8Array} out
 */
export function wideToOemInto(view, first, out){
    const high = highHalf(OEM_PAGE);
    /** @param {number} code */
    const lookup = code=>singleByteOf(code, high);
    for (let i = 0; i < out.length; i++)
    {
        const code = view.getUint16((first + i) * 2, true);
        const b = lookup(code);
        out[i] = b === -1 ? bestFit(String.fromCharCode(code), lookup) ?? 0x5f : b;
    }
}

/** One byte decoded in the guest ANSI page. @param {number} byte */
export function ansiUnit(byte){
    return byte < 128 ? byte : highHalf(ANSI_PAGE)[byte - 128] || byte;
}

/** One UTF-16 unit narrowed as WideCharToMultiByte with no best fit.
 * @param {number} unit @param {number} [substitute]
 */
export function ansiByteOf(unit, substitute = DEFAULT_CHAR){
    const value = singleByteOf(unit, highHalf(ANSI_PAGE));
    return value === -1 ? substitute : value;
}

/**
 * Windows maps ANSI case one byte at a time. If the result has no encoding
 * in that page the original byte survives.
 * @param {number} byte @param {boolean} upper
 */
export function ansiCaseByte(byte, upper){
    const unit = ansiUnit(byte);
    return ansiByteOf(upper ? upcaseUnit(unit) : downcaseUnit(unit), byte);
}

/**
 * @typedef {Object} LocaleHost
 * @property {import('../../../system/port.js').Port & { text: (address: number, wide: boolean,
 *     limit?: number, counted?: boolean) => string, setText: (address: number, text: string,
 *     wide: boolean, room?: number, terminated?: boolean) => number }} guest
 *     The guest (`common/guest.js`), named by what is used of it: its text is
 *     made over this file's ANSI page, so its type is not imported from there.
 * @property {(address: number, unit: number) => number} stringLength
 *           The code units of a NUL-terminated string of 1- or 2-byte units
 *           before its terminator.
 * @property {(code: number) => void} setLastError
 * @property {() => number} [systemTimeMs]
 *           The guest wall clock, for a date or time format given no
 *           SYSTEMTIME of its own. Without it that one case fails.
 * @property {(entry: number, args: number[], thread?: unknown) => Promise<number>} [call]
 *           A stdcall into guest code, for an enumeration's callback. Absent,
 *           the enumerations report not implemented rather than calling.
 * @property {(listener: (thread: any) => void) => void} [onThreadEnd]
 * @property {() => unknown} [callerThread]  Whose call a callback answers.
 * @property {(bytes: number) => number} [allocate]  Guest memory for a format
 *           string the callback reads; absent, enumerations do not call.
 * @property {(address: number) => void} [free]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {import('../common/run-tables.js').RunTables} tables  The run's
 *           constant tables the code pages and string types are read from.
 */

/**
 * CompareString's three-valued answer -- CSTR_LESS_THAN, CSTR_EQUAL or
 * CSTR_GREATER_THAN, 1 to 3 -- in Windows' word sort (`collation.js`),
 * under the NORM_ and SORT_ flags given.
 *
 * @param {string} first @param {string} second @param {number} flags
 */
export function compareStrings(first, second, flags){
    return compareText(first, second, flags) + 2;
}

/**
 * @param {LocaleHost} host
 */
export function createLocaleFunctions(host){
    const { guest } = host;
    const codePage = codePages(host.tables);
    const stringType = stringTypes(host.tables);
    /** @type {ThreadValues<number>} */
    const threadLocales = new ThreadValues(host.onThreadEnd);
    const threadLocale = ()=>threadLocales.get(host.callerThread?.()) ?? LCID_EN_US;

    /**
     * A code page selector or page as the conversions read it: CP_THREAD_ACP
     * is the ANSI page of the thread's locale, the machine's for a locale
     * that has none.
     *
     * @param {number} page
     */
    const pageOf = page=>((page >>> 0) === CP_THREAD_ACP
        ? localeOf(threadLocale())?.ansi || ANSI_CODE_PAGE
        : resolvePage(page));

    /**
     * The source of a conversion, as characters.
     *
     * A length of -1 means the string is NUL-terminated and the terminator
     * travels with it -- so the result of the conversion is terminated too, and
     * the count a caller is told includes it. Every other length is exact and
     * carries no terminator of its own.
     *
     * @param {number} address @param {number} declared @param {number} unit
     * @returns {{ length: number, terminated: boolean }}
     */
    const sourceSpan = (address, declared, unit)=>{
        if ((declared | 0) !== -1)
        {
            return { length: Math.max(declared | 0, 0), terminated: false };
        }
        return { length: host.stringLength(address, unit) + 1, terminated: true };
    };

    /**
     * A span of eight-bit text. A length of -1 means NUL-terminated, and unlike
     * the conversion functions above the terminator is *not* part of what is
     * compared or formatted -- these functions take text, not a buffer.
     *
     * @param {number} address @param {number} declared
     */
    const readAnsiSpan = (address, declared)=>{
        const { length } = sourceSpan(address, declared, 1);
        const wanted = (declared | 0) === -1 ? Math.max(length - 1, 0) : length;
        return guest.text(address, false, wanted, true);
    };

    /** @param {number} address @param {number} declared */
    const readWideSpan = (address, declared)=>{
        const { length } = sourceSpan(address, declared, 2);
        const wanted = (declared | 0) === -1 ? Math.max(length - 1, 0) : length;
        return guest.text(address, true, wanted * 2, true);
    };

    /**
     * A wide string of a count, or to its terminator for a negative one, as
     * far as memory lets it be read: the comparisons stop at the first
     * difference, so a string running into memory it cannot read compares
     * as far as it goes, as Windows' does.
     *
     * @param {number} address @param {number} count
     */
    const readWideCounted = (address, count)=>{
        const wanted = count < 0 ? host.stringLength(address, 2) : count;
        let text = '';
        for (let at = 0; at < wanted; at += 512)
        {
            try
            {
                text += guest.text(address + at * 2, true, Math.min(512, wanted - at) * 2, true);
            }
            catch (e){
                void e;
                for (let unit = at; unit < Math.min(at + 512, wanted); unit++)
                {
                    try
                    {
                        text += guest.text(address + unit * 2, true, 2, true);
                    }
                    catch (_e){
                        void _e;
                        return text;
                    }
                }
            }
        }
        return text;
    };

    /**
     * An ANSI string of a count, or to its terminator for a negative one, in a
     * code page.
     *
     * @param {number} address @param {number} count @param {number} page
     */
    const readAnsiIn = (address, count, page)=>{
        const length = count < 0 ? host.stringLength(address, 1) : count;
        const bytes = guestInput(guest, address, length);
        return codePage(page)?.decode(bytes, false) ?? decodeSingleByte(bytes, page);
    };

    /**
     * LCMapString's body for a locale found: a sort key (`collation.js`) or
     * the text mapped (`lcmap.js`). A sort key's room is in bytes at either
     * width, and one too small is filled with the whole levels it holds; a
     * text's is in characters, and one too small is refused. Only a change
     * of case may map a buffer onto itself.
     *
     * @param {import('./locales.js').Locale} record @param {number} flags
     * @param {number} source @param {number} sourceChars
     * @param {number} destination @param {number} room @param {boolean} wide
     */
    const mapString = (record, flags, source, sourceChars, destination, room, wide)=>{
        if (source === 0 || sourceChars === 0 || room < 0 || (destination === 0 && room !== 0))
        {
            return refuse(ERROR_INVALID_PARAMETER);
        }
        // The A form has no title case: both cases at once are two.
        if (!validMapFlags(flags) || (!wide && (flags & LCMAP_TITLECASE) === LCMAP_TITLECASE))
        {
            return refuse(ERROR_INVALID_FLAGS);
        }
        if (source === destination && (flags & ~(LCMAP_TITLECASE | LOCALE_USE_CP_ACP
            | LCMAP_LINGUISTIC_CASING)) !== 0)
        {
            return refuse(ERROR_INVALID_FLAGS);
        }
        const page = (flags & LOCALE_USE_CP_ACP) !== 0 ? ANSI_CODE_PAGE
            : record.ansi || ANSI_CODE_PAGE;
        const span = sourceSpan(source, anyNegative(sourceChars), wide ? 2 : 1);
        const text = wide ? guest.text(source, true, span.length * 2, true)
            : readAnsiIn(source, span.length, page);
        if ((flags & LCMAP_SORTKEY) !== 0)
        {
            const key = sortKey(text, flags);
            if (room === 0)
            {
                return key.length;
            }
            if (key.length > room)
            {
                let fits = 0;
                key.forEach((byte, at)=>{
                    if (byte === 1 && at < room)
                    {
                        fits = at + 1;
                    }
                });
                guest.setBytes(destination, key.subarray(0, fits));
                return refuse(ERROR_INSUFFICIENT_BUFFER);
            }
            guest.setBytes(destination, key);
            return key.length;
        }
        const turkish = /^(tr|az)(-|$)/.test(record.name);
        const mapped = mapText(text, flags, isSymbol, turkish);
        const bytes = wide ? null : encodeIn(page, mapped, 0, 0).bytes;
        const length = bytes === null ? mapped.length : bytes.length;
        if (room === 0)
        {
            return length;
        }
        if (length > room)
        {
            return refuse(ERROR_INSUFFICIENT_BUFFER);
        }
        if (bytes === null)
        {
            guest.setText(destination, mapped, true, Infinity, false);
        }
        else
        {
            guest.setBytes(destination, bytes);
        }
        return length;
    };

    /**
     * `compareAscii` in the program's memory, null too where some of a text cannot be read: the
     * reading of it whole says how far it goes.
     *
     * @param {number} first @param {number} firstLength @param {number} second
     * @param {number} secondLength @param {1 | 2} unit @param {number} flags
     */
    const asciiOrder = (first, firstLength, second, secondLength, unit, flags)=>{
        try
        {
            return compareAscii(guest, first, firstLength, second, secondLength, unit, flags);
        }
        catch {
            return null;
        }
    };

    /**
     * CompareString's body: the flags checked against those the form takes,
     * both strings read, and compared.
     *
     * @param {number} flags @param {number} allowed
     * @param {number} first @param {number} firstLength
     * @param {number} second @param {number} secondLength
     * @param {1 | 2} unit @param {number} page  a narrow text's, read by no wide one
     */
    const compareSpans = (flags, allowed, first, firstLength, second, secondLength, unit, page)=>{
        if (first === 0 || second === 0)
        {
            return refuse(ERROR_INVALID_PARAMETER);
        }
        if ((flags & ~allowed) !== 0)
        {
            return refuse(ERROR_INVALID_FLAGS);
        }
        const ordered = asciiOrder(first, anyNegative(firstLength), second,
            anyNegative(secondLength), unit, flags);
        return ordered !== null ? ordered + 2 : unit === 1
            ? compareStrings(readAnsiIn(first, firstLength, page),
                readAnsiIn(second, secondLength, page), flags)
            : compareStrings(readWideCounted(first, firstLength),
                readWideCounted(second, secondLength), flags);
    };

    /**
     * A conversion's source length: every negative one, not only -1, means
     * "up to and with the terminator".
     *
     * @param {number} declared
     */
    const anyNegative = declared=>((declared | 0) < 0 ? -1 : declared);

    /** A conversion that met a sequence it may not replace: fails, as asked. */
    const noTranslation = ()=>{
        host.setLastError(ERROR_NO_UNICODE_TRANSLATION);
        return 0;
    };

    /**
     * Text in a page, as WideCharToMultiByte writes it: with the caller's
     * default character when it gives one, and how much of it a short
     * buffer takes.
     *
     * @param {number} page @param {string} text @param {number} flags
     * @param {number} defaultChar  The caller's default character, or 0.
     * @returns {{ bytes: Uint8Array, fit: (room: number) => number,
     *             usedDefault: (written: number) => boolean }}
     */
    const encodeIn = (page, text, flags, defaultChar)=>{
        const whole = (/** @type {number} */ room)=>room;
        if (page === CP_UTF8)
        {
            const units = Array.from({ length: text.length }, (_, at)=>text.charCodeAt(at));
            return { bytes: Uint8Array.from(utf8FromUnits(units).bytes.flat()), fit: whole,
                usedDefault: ()=>false };
        }
        if (page === CP_UTF7)
        {
            return { ...encodeUtf7(text), usedDefault: ()=>false };
        }
        const given = defaultChar === 0 ? null : guest.u16(defaultChar);
        const bestFits = (flags & WC_NO_BEST_FIT_CHARS) === 0;
        const table = codePage(page);
        if (table !== null)
        {
            const fallback = given === null ? null
                : table.isLead(given & 0xff) && given > 0xff
                    ? [given & 0xff, given >> 8] : [given & 0xff];
            return table.encode(text, flags, fallback);
        }
        const { bytes, firstDefault } = encodeSingleByte(text, page,
            given === null ? DEFAULT_CHAR : given & 0xff, bestFits);
        return { bytes, fit: whole,
            usedDefault: written=>firstDefault !== -1 && firstDefault < written };
    };

    /**
     * Whether this machine converts a page.
     *
     * @param {number} page
     */
    const isCarried = page=>KNOWN_PAGES.includes(page) || codePage(page) !== null;

    /** UTF-7 and the symbol page refuse every conversion flag. @param {number} page */
    const takesNoFlags = page=>page === CP_UTF7 || page === CP_SYMBOL;

    /**
     * What EnumSystemLocales hands out for its flags: the locale's LCID as
     * eight hex digits, or nothing for the alternate sorts alone.
     *
     * @param {number} flags
     * @returns {string[]}
     */
    const systemLocales = flags=>{
        const hex = (/** @type {number} */ lcid)=>lcid.toString(16).toUpperCase().padStart(8, '0');
        const alternates = (flags & LCID_ALTERNATE_SORTS) !== 0
            ? [...ALTERNATE_SORTS.keys()].map(hex) : [];
        const defaults = (flags & ~LCID_ALTERNATE_SORTS) === 0 && flags !== 0 ? []
            : LOCALES.filter(locale=>!locale.neutral).map(locale=>hex(locale.lcid));
        return [...defaults, ...alternates];
    };

    /** @param {number} locale */
    const isOurLocale = locale=>localeOf(locale) !== null;

    /**
     * The two-call protocol these three share: with a count of zero, the room
     * needed *including* the terminator and nothing written; otherwise the
     * length written *including* the terminator, or a failure when it does not
     * fit. Note that this differs from the path functions elsewhere, which
     * report the length without the terminator on success -- the difference is
     * real and a caller of both has to know which it is holding.
     *
     * @param {string} text @param {number} buffer @param {number} count
     * @param {boolean} isWide @param {number} [page]  The ANSI form's code page.
     */
    const writeAnswer = (text, buffer, count, isWide, page = ANSI_CODE_PAGE)=>{
        const encoded = isWide ? null : encodeIn(page, `${text}\0`, 0, 0);
        const needed = encoded === null ? text.length + 1 : encoded.bytes.length;
        if (count === 0)
        {
            return needed;
        }
        // A buffer too small is filled as far as it goes, and refused.
        const room = Math.min(needed, Math.max(count, 0));
        if (buffer !== 0 && room > 0)
        {
            if (encoded === null)
            {
                guest.setText(buffer, text, true, room, room === needed);
            }
            else
            {
                guest.setBytes(buffer, encoded.bytes.subarray(0, encoded.fit(room)));
            }
        }
        if (buffer === 0 || needed > count)
        {
            host.setLastError(ERROR_INSUFFICIENT_BUFFER);
            return 0;
        }
        return needed;
    };

    /**
     * EnumTimeFormats' and EnumDateFormats' body: each format as a
     * NUL-terminated string in guest memory, the callback called with it, and
     * the whole run stopped the moment the callback answers zero. The answer is
     * the callback's last answer, or zero when it never ran -- a null
     * callback, no allocation, no bridge.
     *
     * @param {number} proc @param {readonly string[]} formats @param {boolean} wide
     * @param {number[]} [after]  The arguments the callback takes after the text.
     * @returns {number | Promise<number>}
     */
    const enumerateFormats = (proc, formats, wide, after = [])=>{
        const call = host.call;
        const allocate = host.allocate;
        if (!call || !allocate || wholeAddress(proc) === 0)
        {
            return 0;
        }
        const thread = host.callerThread?.();
        const longest = formats.reduce((max, format)=>Math.max(max, format.length), 0);
        const block = allocate((longest + 1) * (wide ? 2 : 1));
        if (block === 0)
        {
            return 0;
        }
        const run = async()=>{
            let answer = 1;
            for (const format of formats)
            {
                guest.setText(block, format, wide);
                answer = (await call(wholeAddress(proc), [block, ...after], thread)) | 0;
                if (answer === 0)
                {
                    break;
                }
            }
            host.free?.(block);
            void answer;
            return 1;
        };
        return run();
    };

    /**
     * EnumDateFormats: the list its kind names, the code page flag set aside.
     *
     * @param {number} proc @param {number} flags @param {boolean} wide
     * @param {number[]} [after]  The arguments the callback takes after the text.
     * @returns {number | Promise<number>}
     */
    const enumerateDateFormats = (proc, flags, wide, after = [])=>{
        const kind = flags & ~LOCALE_USE_CP_ACP;
        const formats = kind === 0 || kind === DATE_SHORTDATE ? SHORT_DATE_FORMATS
            : kind === DATE_LONGDATE ? LONG_DATE_FORMATS
                : kind === DATE_YEARMONTH ? YEAR_MONTH_FORMATS : null;
        if (formats === null)
        {
            host.setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        return enumerateFormats(proc, formats, wide, after);
    };

    /**
     * A NUMBERFMT or CURRENCYFMT read out of the guest, or the locale's own
     * picture when the caller passed none.
     *
     * @param {number} address @param {boolean} wide @param {boolean} currency
     * @param {import("./locales.js").Locale} record @param {number} flags
     * @returns {Readonly<NumberPicture> | null} null for a picture Windows refuses
     */
    const numberPicture = (address, wide, currency, record, flags)=>{
        if (address === 0)
        {
            const own = flags & LOCALE_NOUSEROVERRIDE;
            const text = (/** @type {number} */ type)=>String(valueOf(record, own | type) ?? '');
            const number = (/** @type {number} */ type)=>Number(valueOf(record, own | type) ?? 0);
            return currency ? {
                digits: number(LCTYPE.ICURRDIGITS), leadingZero: number(LCTYPE.ILZERO),
                grouping: groupingOfText(text(LCTYPE.SMONGROUPING)),
                decimal: text(LCTYPE.SMONDECIMALSEP), thousand: text(LCTYPE.SMONTHOUSANDSEP),
                negativeOrder: number(LCTYPE.INEGCURR), positiveOrder: number(LCTYPE.ICURRENCY),
                symbol: text(LCTYPE.SCURRENCY),
            } : {
                digits: number(LCTYPE.IDIGITS), leadingZero: number(LCTYPE.ILZERO),
                grouping: groupingOfText(text(LCTYPE.SGROUPING)), decimal: text(LCTYPE.SDECIMAL),
                thousand: text(LCTYPE.STHOUSAND), negativeOrder: number(LCTYPE.INEGNUMBER),
            };
        }
        /** @param {number} at the field's offset in NUMBERFMT or CURRENCYFMT */
        const field = at=>guest.u32(address + at);
        const strings = (currency ? [12, 16, 28] : [12, 16]).map(field);
        const negativeOrder = field(20);
        const positiveOrder = currency ? field(24) : 0;
        // A separator or symbol missing, or an order past the last there is,
        // is a picture Windows refuses.
        if (strings.includes(0) || negativeOrder > (currency ? 15 : 4) || positiveOrder > 3)
        {
            return null;
        }
        const [decimal, thousand, symbol] = strings.map(text=>
            (wide ? readWideSpan : readAnsiSpan)(text, -1));
        return {
            digits: field(0),
            leadingZero: field(4),
            grouping: groupingOfNumber(field(8)),
            decimal, thousand, negativeOrder, positiveOrder, symbol,
        };
    };

    /**
     * The integer digits in groups, as a grouping says: a group of 0 at the
     * start is none, one further on an empty group; the digits left when the
     * sizes run out are the last group.
     *
     * @param {string} whole @param {Grouping} grouping @param {string} separator
     */
    const group = (whole, grouping, separator)=>{
        const { sizes, repeat } = grouping;
        const parts = [];
        let rest = whole;
        for (let at = sizes[0] === 0 ? 1 : 0; rest.length > 0; at++)
        {
            const size = at < sizes.length ? sizes[at] : repeat ? sizes[sizes.length - 1] : -1;
            if (size < 0 || rest.length <= size)
            {
                break;
            }
            parts.unshift(rest.slice(rest.length - size));
            rest = rest.slice(0, rest.length - size);
        }
        parts.unshift(rest);
        return parts.join(separator);
    };

    /**
     * A number, or an amount of money, as text in the picture given.
     *
     * The value arrives as text too -- digits, one optional point, one
     * optional leading minus -- and is never turned into a float on the way:
     * a size in bytes has more digits than a double keeps. It is rounded half
     * up at the last place the picture keeps, on the digits themselves.
     *
     * @param {string} value @param {Readonly<NumberPicture>} picture
     * @param {boolean} currency
     * @returns {string | null} null when the value is not a number
     */
    const formatNumber = (value, picture, currency)=>{
        const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(value);
        if (!match || match[2].length + (match[3]?.length ?? 0) === 0)
        {
            return null;
        }
        const kept = match[2].length + picture.digits;
        const all = `${match[2]}${match[3] ?? ''}`.padEnd(kept + 1, '0');
        let digits = all.slice(0, kept);
        if (all.charCodeAt(kept) >= 0x35)
        {
            // Plus one, carried through the trailing nines; past the first
            // digit it makes the number a digit longer.
            const nines = digits.length - digits.replace(/9+$/, '').length;
            const head = digits.slice(0, digits.length - nines);
            digits = `${head === '' ? '1'
                : `${head.slice(0, -1)}${Number(head[head.length - 1]) + 1}`}${'0'.repeat(nines)}`;
        }
        let whole = digits.slice(0, digits.length - picture.digits).replace(/^0+/, '');
        const fraction = digits.slice(digits.length - picture.digits);
        if (whole === '')
        {
            whole = picture.leadingZero !== 0 ? '0' : '';
        }
        whole = group(whole, picture.grouping, picture.thousand);
        const magnitude = fraction === '' ? whole : `${whole}${picture.decimal}${fraction}`;
        const negative = match[1] === '-' && /[1-9]/.test(digits);
        if (currency)
        {
            const shape = negative ? CURRENCY_NEGATIVE[picture.negativeOrder]
                : CURRENCY_POSITIVE[picture.positiveOrder ?? 0];
            return shape.replace('$', picture.symbol ?? '').replace('1', magnitude);
        }
        if (!negative)
        {
            return magnitude;
        }
        // NegativeOrder: 0 "(1.1)", 1 "-1.1", 2 "- 1.1", 3 "1.1-", 4 "1.1 -".
        switch (picture.negativeOrder)
        {
            case 0: return `(${magnitude})`;
            case 2: return `- ${magnitude}`;
            case 3: return `${magnitude}-`;
            case 4: return `${magnitude} -`;
            default: return `-${magnitude}`;
        }
    };

    /**
     * What SetLocaleInfo changed, by type: the user's own values, which
     * GetLocaleInfo answers unless LOCALE_NOUSEROVERRIDE asks past them.
     *
     * @type {Map<number, string>}
     */
    const userValues = new Map();

    /**
     * SetLocaleInfo in either width: one of the values a user may change,
     * replaced for this user. The rest are the locale's and refused as a bad
     * flag (Wine's locale.c test_SetLocaleInfo walks every type).
     *
     * @param {number} locale @param {number} type @param {string | null} value
     */
    const setLocaleInfo = (locale, type, value)=>{
        if (!isOurLocale(locale) || value === null)
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const wanted = type & ~LOCALE_USE_CP_ACP;
        if (!USER_SETTABLE.has(wanted))
        {
            host.setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        userValues.set(wanted, value);
        return 1;
    };

    /**
     * A locale's answer to an LCTYPE, as text or with LOCALE_RETURN_NUMBER as a
     * number, and null where it has none: the user's own value first for the
     * machine's locale unless LOCALE_NOUSEROVERRIDE asks past it, and with
     * LOCALE_RETURN_GENITIVE_NAMES a month as a date names it.
     *
     * @param {import('./locales.js').Locale} record @param {number} type
     * @returns {string | number | null}
     */
    const valueOf = (record, type)=>{
        const wanted = type & ~LOCALE_FLAGS;
        const values = localeValues(record);
        const own = record === MACHINE_LOCALE && (type & LOCALE_NOUSEROVERRIDE) === 0
            ? userValues.get(wanted) : undefined;
        const asNumber = (type & LOCALE_RETURN_NUMBER) !== 0;
        if (isNumberType(wanted))
        {
            const number = own === undefined ? values.numbers.get(wanted) : Number(own);
            if (number === undefined)
            {
                return null;
            }
            if (asNumber)
            {
                return number;
            }
            return own ?? (HEX_TYPES.includes(wanted) ? number.toString(16).padStart(4, '0')
                : wanted === LCTYPE.IDEFAULTEBCDICCODEPAGE ? String(number).padStart(3, '0')
                    : String(number));
        }
        if (asNumber)
        {
            return null;
        }
        const text = own ?? values.strings.get(wanted);
        if (text === undefined)
        {
            return null;
        }
        if ((type & LOCALE_RETURN_GENITIVE_NAMES) !== 0 && wanted >= LOCALE_SMONTHNAME1
            && wanted < LOCALE_SMONTHNAME1 + 12)
        {
            return values.strings.get(GENITIVE + wanted - LOCALE_SMONTHNAME1) ?? text;
        }
        return text;
    };

    /**
     * @param {number} locale @param {number} type @param {number} buffer
     * @param {number} count @param {boolean} isWide
     */
    const localeInfo = (locale, type, buffer, count, isWide)=>{
        const record = localeOf(locale);
        if (record === null)
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        return answerInfo(record, type, buffer, count, isWide);
    };

    /**
     * GetLocaleInfo's answer for a locale found, by LCID or by name.
     *
     * @param {import('./locales.js').Locale} record @param {number} type
     * @param {number} buffer @param {number} count @param {boolean} isWide
     */
    const answerInfo = (record, type, buffer, count, isWide)=>{
        const wanted = type & ~LOCALE_FLAGS;
        const genitive = (type & LOCALE_RETURN_GENITIVE_NAMES) !== 0;
        const answer = valueOf(record, type);
        // What the type cannot be asked for is a bad flag rather than a bad
        // parameter, and a caller that tells the two apart retries without
        // the flag: a string has no number, and only the wide form carries
        // the genitive month names.
        if (answer === null || (!isWide && WIDE_ONLY_TYPES.includes(wanted))
            || (genitive && (!isWide || wanted < LOCALE_SMONTHNAME1
            || (wanted > LOCALE_SMONTHNAME1 + 11 && wanted !== LOCALE_SMONTHNAME13))))
        {
            host.setLastError(ERROR_INVALID_FLAGS);
            return 0;
        }
        if (typeof answer === 'number')
        {
            const bytes = 4;
            const needed = isWide ? bytes / 2 : bytes;
            if (count === 0)
            {
                return needed;
            }
            if (buffer === 0 || needed > count)
            {
                host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                return 0;
            }
            const value = new Uint8Array(bytes);
            new DataView(value.buffer).setUint32(0, answer, true);
            guest.setBytes(buffer, value);
            return needed;
        }
        return writeAnswer(answer, buffer, count, isWide, record.ansi || ANSI_CODE_PAGE);
    };

    /**
     * The SYSTEMTIME a date or time format was given, or the clock when it was
     * given none. Null when there is neither.
     *
     * @param {number} address
     * @returns {{ year: number, month: number, day: number, weekday: number,
     *             hour: number, minute: number, second: number } | null}
     */
    const timeOf = address=>{
        if (address !== 0)
        {
            const [year, month, day] = [0, 2, 6].map(at=>guest.u16(address + at));
            return {
                year,
                month,
                // The date's own weekday: a caller's wDayOfWeek is not read.
                weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
                day,
                hour: guest.u16(address + 8),
                minute: guest.u16(address + 10),
                second: guest.u16(address + 12),
            };
        }
        if (!host.systemTimeMs)
        {
            return null;
        }
        const now = new Date(host.systemTimeMs());
        return {
            year: now.getUTCFullYear(),
            month: now.getUTCMonth() + 1,
            weekday: now.getUTCDay(),
            day: now.getUTCDate(),
            hour: now.getUTCHours(),
            minute: now.getUTCMinutes(),
            second: now.getUTCSeconds(),
        };
    };

    /**
     * What a thread said of its user interface's language: the languages
     * SetThreadPreferredUILanguages gave it, and the one SetThreadUILanguage
     * did, which wins over them.
     *
     * @type {WeakMap<object, { languages: number[], ui: number }>}
     */
    const threadLanguages = new WeakMap();
    const unthreaded = { languages: /** @type {number[]} */ ([]), ui: 0 };
    const languagesOf = ()=>{
        const thread = host.callerThread?.();
        if (!thread || typeof thread !== 'object')
        {
            return unthreaded;
        }
        const known = threadLanguages.get(thread);
        if (known)
        {
            return known;
        }
        const fresh = { languages: /** @type {number[]} */ ([]), ui: 0 };
        threadLanguages.set(thread, fresh);
        return fresh;
    };

    /**
     * A language as the preferred-UI-language calls write it: its LANGID in
     * four hex digits, or its locale's name.
     *
     * @param {number} id @param {number} flags
     */
    const languageText = (id, flags)=>((flags & MUI_LANGUAGE_ID) !== 0
        ? id.toString(16).toUpperCase().padStart(4, '0')
        : LANGUAGE_NAMES.get(id) ?? localeByLcid(id)?.name ?? '');

    /**
     * The LANGID a language is named by, or 0 for none: a specific locale
     * this machine has, by its LANGID or its name. A thread may prefer any of
     * them; which ones the machine shows its own interface in is the
     * system's and the user's list (`LANGUAGE_NAMES`).
     *
     * @param {string} text @param {number} flags
     * @returns {number}
     */
    const languageOf = (text, flags)=>{
        const found = (flags & MUI_LANGUAGE_ID) !== 0
            ? /^[0-9a-f]{1,4}$/i.test(text) ? localeByLcid(parseInt(text, 16)) : null
            : localeByName(text);
        return found && !found.neutral ? found.lcid & 0xffff : 0;
    };

    const BOTH_NAMINGS = MUI_LANGUAGE_ID | MUI_LANGUAGE_NAME;

    /**
     * Only the flags a call takes, naming its languages one way at most.
     *
     * @param {number} flags @param {number} allowed
     */
    const namingFlags = (flags, allowed)=>(flags & ~allowed) === 0
        && (flags & BOTH_NAMINGS) !== BOTH_NAMINGS;

    /**
     * The answer the preferred-UI-language calls share: a multi-string, each
     * language terminated and an empty string closing the list, its size in
     * characters with every terminator counted. With no buffer and a size of
     * zero, the size and count alone; a buffer too small is refused, told the
     * size it needs.
     *
     * @param {number[]} languages @param {number} flags
     * @param {number} countAddress @param {number} buffer @param {number} sizeAddress
     * @returns {number} 0, or the Win32 error the call fails with
     */
    const answerLanguages = (languages, flags, countAddress, buffer, sizeAddress)=>{
        if (countAddress === 0 || sizeAddress === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const room = guest.u32(sizeAddress);
        if (buffer === 0 && room !== 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const text = languages.length === 0 ? '\0\0'
            : `${languages.map(id=>`${languageText(id, flags)}\0`).join('')}\0`;
        guest.set32(sizeAddress, text.length);
        if (buffer !== 0 && room < text.length)
        {
            return ERROR_INSUFFICIENT_BUFFER;
        }
        if (buffer !== 0)
        {
            guest.setText(buffer, text.slice(0, -1), true);
        }
        guest.set32(countAddress, languages.length);
        return 0;
    };

    /**
     * The machine's languages and the user's are both the one there is.
     *
     * @param {number} allowed @returns {(args: number[]) => number}
     */
    const fixedLanguages = allowed=>([flags, count, buffer, size])=>
        (namingFlags(flags >>> 0, allowed)
            ? answerLanguages([UI_LANGUAGE], flags >>> 0, count >>> 0, buffer >>> 0, size >>> 0)
            : ERROR_INVALID_PARAMETER);
    const systemLanguages = fixedLanguages(MUI_LANGUAGE_ID | MUI_LANGUAGE_NAME
        | MUI_MACHINE_LANGUAGE_SETTINGS);
    const userLanguages = fixedLanguages(MUI_LANGUAGE_ID | MUI_LANGUAGE_NAME);

    /**
     * The thread's own languages; without MUI_THREAD_LANGUAGES, the user's
     * when it named none, and with the fallbacks asked for merged in after.
     *
     * @param {number[]} args
     */
    const threadPreferred = ([flags, count, buffer, size])=>{
        const asked = flags >>> 0;
        if (!namingFlags(asked, MUI_LANGUAGE_ID | MUI_LANGUAGE_NAME | MUI_UI_FALLBACK
            | MUI_THREAD_LANGUAGES | MUI_FILTERS))
        {
            return ERROR_INVALID_PARAMETER;
        }
        const { languages } = languagesOf();
        const merged = (asked & MUI_THREAD_LANGUAGES) !== 0 ? languages
            : [...new Set(languages.length === 0 || (asked & MUI_UI_FALLBACK) !== 0
                ? [...languages, UI_LANGUAGE] : languages)];
        return answerLanguages(merged, asked, count >>> 0, buffer >>> 0, size >>> 0);
    };

    /** A Win32 answer: TRUE, or FALSE with the error for GetLastError. @param {number} error */
    const asBool = error=>{
        if (error !== 0)
        {
            host.setLastError(error);
            return 0;
        }
        return 1;
    };

    /** The same answer as ntdll's own entry gives it. @param {number} error */
    const asStatus = error=>(error === 0 ? STATUS.SUCCESS
        : error === ERROR_INSUFFICIENT_BUFFER ? STATUS.BUFFER_TOO_SMALL : STATUS.INVALID_PARAMETER);

    /** @param {number} error @returns {0} */
    const refuse = error=>{
        host.setLastError(error);
        return 0;
    };

    /**
     * The locale a name names, or null for one this machine does not have:
     * no name is the user's, "" the invariant locale, and
     * LOCALE_NAME_SYSTEM_DEFAULT the system's; a neutral name is its own
     * locale, as the name-based calls read it.
     *
     * @param {number} address
     * @returns {import('./locales.js').Locale | null}
     */
    const localeOfName = address=>{
        if (address === 0)
        {
            return MACHINE_LOCALE;
        }
        const name = readWideSpan(address, -1);
        if (name === '')
        {
            return INVARIANT_LOCALE;
        }
        return name.toLowerCase() === '!x-sys-default-locale' ? MACHINE_LOCALE
            : localeByName(name);
    };

    /**
     * EnumCalendarInfo or its Ex form, at either width:
     *
     *     BOOL EnumCalendarInfo(CALINFO_ENUMPROC, LCID, CALID Calendar, CALTYPE)
     *
     * The callback is given the Gregorian calendar's answer to the CALTYPE --
     * the one calendar the locale has, so asking for another enumerates none
     * -- and the Ex form's callback the calendar's number after it.
     *
     * @param {string} sig
     * @param {boolean} wide @param {boolean} ex
     */
    const calendarInfo = (sig, wide, ex)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [proc, locale, calendar, type])=>{
            const text = CALENDAR_INFO[(type >>> 0) & ~CAL_FLAGS];
            if (!isOurLocale(locale >>> 0) || text === undefined)
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            const wanted = wholeAddress(calendar);
            return wanted !== ENUM_ALL_CALENDARS && wanted !== CAL_GREGORIAN ? 1
                : enumerateFormats(proc, [text], wide, ex ? [CAL_GREGORIAN] : []);
        },
    });

    /** @param {boolean} wide */
    const enumUILanguages = wide=>({
        sig: 'BOOL EnumUILanguages(UILANGUAGE_ENUMPROC lpUILanguageEnumProc, DWORD dwFlags, '
            + 'LONG_PTR lParam)',
        /** @param {number[]} args */
        handler: args=>{
            const [proc, flags] = args;
            if (wholeAddress(proc) === 0)
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            const asked = flags >>> 0;
            if (asked !== 0 && asked !== MUI_LANGUAGE_ID && asked !== MUI_LANGUAGE_NAME)
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            const text = asked === MUI_LANGUAGE_NAME
                ? /** @type {string} */ (LANGUAGE_NAMES.get(UI_LANGUAGE))
                : UI_LANGUAGE.toString(16).toUpperCase().padStart(4, '0');
            const parameter = /** @type {number} */ (forwarded(args, 2, true));
            const ran = enumerateFormats(proc, [text], wide, [parameter]);
            // A number back means the callback was never run -- no bridge to
            // run it, or no memory for its text -- and the call says so.
            return ran instanceof Promise ? ran.then(()=>1) : refuse(ERROR_CALL_NOT_IMPLEMENTED);
        },
    });

    /** @param {boolean} wide */
    const calendarValue = wide=>({
        sig: 'int GetCalendarInfo(LCID Locale, CALID Calendar, CALTYPE CalType, LPSTR lpCalData, '
            + 'int cchData, LPDWORD lpValue)',
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [locale, calendar, type, buffer, count, value])=>{
            const kind = (type >>> 0) & ~CAL_FLAGS;
            // Every calendar Windows has answers its two-digit-year limit,
            // whatever calendars the locale uses; anything else only the
            // locale's own does.
            const limit = kind === CAL_ITWODIGITYEARMAX
                ? TWO_DIGIT_YEAR_MAX.get(calendar >>> 0) : undefined;
            if (!isOurLocale(locale >>> 0)
                || ((calendar >>> 0) !== CAL_GREGORIAN && limit === undefined))
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            const text = limit ?? CALENDAR_INFO[kind];
            if (text === undefined)
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            if (((type >>> 0) & CAL_RETURN_NUMBER) === 0)
            {
                return writeAnswer(text, wholeAddress(buffer), count | 0, wide);
            }
            if (!CALENDAR_NUMBERS.includes(kind))
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            if ((value >>> 0) === 0)
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            guest.set32(wholeAddress(value), Number(text));
            return wide ? 2 : 4;
        },
    });

    const noCoordinates = createRefusals(host)('GetGeoInfo', {
        lastError: ERROR_INVALID_PARAMETER,
        why: 'the location table holds no coordinates',
    });

    /** @param {boolean} wide */
    const geoInfo = wide=>({
        sig: 'int GetGeoInfo(GEOID Location, GEOTYPE GeoType, LPSTR lpGeoData, int cchData, '
            + 'LANGID LangId)',
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [location, type, buffer, count, language])=>{
            const place = GEO_LOCATIONS.get(location | 0);
            if (!place)
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            const kind = type >>> 0;
            if (kind === GEO_LATITUDE || kind === GEO_LONGITUDE)
            {
                return noCoordinates.handler();
            }
            if (kind === GEO_TIMEZONES || kind === GEO_OFFICIALLANGUAGES)
            {
                return 0;
            }
            const asked = (language & 0xffff) || LANGID_EN_US;
            if ((kind === GEO_RFC1766 || kind === GEO_LCID) && asked !== LANGID_EN_US)
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            const answers = {
                [GEO_NATION]: String(location | 0),
                [GEO_ISO2]: place.iso2,
                [GEO_ISO3]: place.iso3,
                [GEO_RFC1766]: `en-${place.iso2}`.toLowerCase(),
                [GEO_LCID]: asked.toString(16).toUpperCase().padStart(8, '0'),
                [GEO_FRIENDLYNAME]: place.name,
                [GEO_OFFICIALNAME]: place.official,
            };
            const text = /** @type {Record<number, string>} */ (answers)[kind];
            if (text === undefined)
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            const needed = text.length + 1;
            const room = count | 0;
            if (room === 0)
            {
                return needed;
            }
            // Cut, it is copied as far as it goes with no terminator.
            if ((buffer >>> 0) !== 0)
            {
                guest.setText(wholeAddress(buffer), text, wide, room, needed <= room);
            }
            if (needed > room || (buffer >>> 0) === 0)
            {
                return refuse(ERROR_INSUFFICIENT_BUFFER);
            }
            return needed;
        },
    });

    /**
     * FoldString, at either width:
     *
     *     int FoldStringW(DWORD dwMapFlags, LPCWSTR lpSrcStr, int cchSrc,
     *                     LPWSTR lpDestStr, int cchDest)
     *
     * Composing, decomposing and expanding ligatures exclude one another; one
     * buffer for source and destination, no source or an empty one, and a
     * negative room are refused. The ANSI form folds the text the ANSI page
     * decodes and writes back what that page can hold of the answer.
     *
     * @param {boolean} wide
     */
    const foldString = wide=>({
        sig: 'int FoldString(DWORD dwMapFlags, LPCWSTR lpSrcStr, int cchSrc, LPWSTR lpDestStr, '
            + 'int cchDest)',
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [flags, source, sourceChars, destination, room])=>{
            const asked = flags >>> 0;
            const exclusive = [MAP_PRECOMPOSED, MAP_COMPOSITE, MAP_EXPAND_LIGATURES]
                .filter(bit=>(asked & bit) !== 0).length;
            if (asked === 0 || (asked & ~MAP_FLAGS) !== 0 || exclusive > 1)
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            if ((source >>> 0) === 0 || (sourceChars | 0) === 0 || (room | 0) < 0
                || wholeAddress(source) === wholeAddress(destination))
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            const span = sourceSpan(wholeAddress(source), sourceChars, wide ? 2 : 1);
            const folded = fold(wide ? guest.text(wholeAddress(source), true, span.length * 2, true)
                : guest.text(wholeAddress(source), false, span.length, true),
            asked);
            // Back to the ANSI page as WideCharToMultiByte with no flags writes
            // it: with best fit, so a decomposed accent is its spacing form.
            const bytes = wide ? null
                : encodeSingleByte(folded, ANSI_CODE_PAGE, DEFAULT_CHAR, true).bytes;
            const length = bytes ? bytes.length : folded.length;
            if ((room | 0) === 0)
            {
                return length;
            }
            if (length > (room | 0))
            {
                return refuse(ERROR_INSUFFICIENT_BUFFER);
            }
            if (bytes)
            {
                guest.setBytes(wholeAddress(destination), bytes);
            }
            else
            {
                guest.setText(wholeAddress(destination), folded, true, Infinity, false);
            }
            return length;
        },
    });

    /**
     * GetCPInfo's CPINFO, or with a width GetCPInfoEx's CPINFOEX, for a page
     * this build converts; any other is refused.
     *
     * MaxCharSize, then DefaultChar, then the lead-byte ranges. Every page
     * here is single byte or UTF-8, so no lead-byte range is reported and the
     * array stays zero -- which is how a caller learns the page has no
     * double-byte sequences.
     *
     * @param {number} page @param {number} info @param {boolean | null} wide
     */
    const pageInfo = (page, info, wide)=>{
        const resolved = pageOf(page);
        if (!isCarried(resolved))
        {
            return refuse(ERROR_INVALID_PARAMETER);
        }
        const table = codePage(resolved);
        const name = table?.name ?? PAGE_NAMES[/** @type {keyof typeof PAGE_NAMES} */ (resolved)];
        const bytes = new Uint8Array(wide === null ? CPINFO_SIZE
            : CPINFOEX_NAME + MAX_PATH * (wide ? 2 : 1));
        const view = new DataView(bytes.buffer);
        view.setUint32(0, resolved === CP_UTF8 ? 4 : resolved === CP_UTF7 ? 5
            : table?.maxCharSize ?? 1, true);
        bytes[4] = DEFAULT_CHAR;
        // LeadByte: up to five ranges, the sixth pair left zero to end them.
        bytes.set((table?.leadRanges ?? []).slice(0, 10), 6);
        if (wide !== null)
        {
            view.setUint16(CPINFO_SIZE, 0xfffd, true);
            view.setUint32(CPINFO_SIZE + 2, resolved, true);
            [...name].forEach((character, at)=>(wide
                ? view.setUint16(CPINFOEX_NAME + at * 2, character.charCodeAt(0), true)
                : view.setUint8(CPINFOEX_NAME + at, character.charCodeAt(0))));
        }
        guest.setBytes(info, bytes);
        return 1;
    };

    /**
     * A date GetDateFormat takes: one of the Gregorian calendar's that
     * Windows' clock can hold, its time of day and weekday never looked at.
     *
     * @param {NonNullable<ReturnType<typeof timeOf>>} when
     */
    const isDate = when=>when.year >= 1601 && when.year <= 30827
        && when.month >= 1 && when.month <= 12 && when.day >= 1
        && when.day <= new Date(Date.UTC(when.year, when.month, 0)).getUTCDate();

    /** @param {NonNullable<ReturnType<typeof timeOf>>} when */
    const isTimeOfDay = when=>when.hour < 24 && when.minute < 60 && when.second < 60;

    /**
     * GetDateFormat or GetTimeFormat, at either width:
     *
     *     int GetDateFormatA/W(LCID, DWORD dwFlags, const SYSTEMTIME *,
     *                          LPCTSTR lpFormat, LPTSTR lpDateStr, int cchDate)
     *
     * A NULL SYSTEMTIME means now, which is the only reason this needs a clock
     * at all. A NULL format means the locale's own short or long picture,
     * chosen by the flags; a picture of the caller's comes with no flags for
     * a date, and without LOCALE_NOUSEROVERRIDE for a time.
     *
     * @param {string} sig
     * @param {boolean} wide @param {boolean} date
     */
    const whenFormat = (sig, wide, date)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [locale, flags, time, format, buffer, count])=>{
            const record = localeOf(locale >>> 0);
            return record === null ? refuse(ERROR_INVALID_PARAMETER)
                : formatWhen(record, flags >>> 0, wholeAddress(time), wholeAddress(format),
                    wholeAddress(buffer),
                    count | 0, wide, date);
        },
    });

    /**
     * The ANSI text at an address in a code page: what an A call is handed
     * in its locale's page.
     *
     * @param {number} address @param {number} page
     */
    const readTextIn = (address, page)=>readAnsiIn(address, -1, page);

    /**
     * The names a locale's dates and times are written with.
     *
     * @param {import('./locales.js').Locale} record
     * @returns {import('./datetime-format.js').CalendarNames}
     */
    const calendarNamesOf = record=>{
        const text = (/** @type {number} */ type)=>String(valueOf(record, type) ?? '');
        /** Sunday first, from LCTYPEs that start on Monday. */
        const week = (/** @type {number} */ first)=>[6, 0, 1, 2, 3, 4,
            5].map(day=>text(first + day));
        const months = Array.from({ length: 12 }, (_, at)=>text(LOCALE_SMONTHNAME1 + at));
        const genitive = months.map((month, at)=>text(LOCALE_SMONTHNAME1 + at
            | LOCALE_RETURN_GENITIVE_NAMES));
        return {
            days: week(LCTYPE.SDAYNAME1),
            shortDays: week(LCTYPE.SABBREVDAYNAME1),
            months,
            shortMonths: Array.from({ length: 12 }, (_, at)=>text(LCTYPE.SABBREVMONTHNAME1 + at)),
            genitive: genitive.some((name, at)=>name !== months[at]) ? genitive : null,
            am: text(LCTYPE.S1159),
            pm: text(LCTYPE.S2359),
            era: CALENDAR_INFO[4],
        };
    };

    /**
     * GetDateFormat's or GetTimeFormat's answer for a locale found.
     *
     * A date's flags pick its picture -- short, long, year and month, month
     * and day, one at most -- and come with no picture of the caller's; a
     * time's take fields out and may come with one, LOCALE_NOUSEROVERRIDE
     * apart. A date's time of day is not looked at, nor a time's date. An A
     * call's text is in the locale's own ANSI page unless LOCALE_USE_CP_ACP.
     *
     * @param {import('./locales.js').Locale} record @param {number} flags
     * @param {number} time @param {number} format @param {number} buffer
     * @param {number} count @param {boolean} wide @param {boolean} date
     */
    const formatWhen = (record, flags, time, format, buffer, count, wide, date)=>{
        if (buffer === 0 && count !== 0)
        {
            return refuse(ERROR_INVALID_PARAMETER);
        }
        const kinds = flags & (DATE_SHORTDATE | DATE_LONGDATE | DATE_YEARMONTH | DATE_MONTHDAY);
        const allowed = date ? DATE_FLAGS : TIME_FLAGS;
        if ((flags & ~allowed) !== 0 || (date && (kinds & (kinds - 1)) !== 0)
            || (format !== 0 && (flags & (date ? allowed & ~LOCALE_USE_CP_ACP
                : LOCALE_NOUSEROVERRIDE)) !== 0))
        {
            return refuse(ERROR_INVALID_FLAGS);
        }
        const page = (flags & LOCALE_USE_CP_ACP) !== 0 ? ANSI_CODE_PAGE
            : record.ansi || ANSI_CODE_PAGE;
        const when = timeOf(time);
        if (!when || !(date ? isDate(when) : isTimeOfDay(when)))
        {
            return refuse(ERROR_INVALID_PARAMETER);
        }
        const own = (flags & LOCALE_NOUSEROVERRIDE) !== 0 ? LOCALE_NOUSEROVERRIDE : 0;
        const picture = format !== 0 ? (wide ? readWideSpan(format, -1) : readTextIn(format, page))
            : String(valueOf(record, own | (!date ? LCTYPE.STIMEFORMAT
                : kinds === DATE_LONGDATE ? LCTYPE.SLONGDATE
                    : kinds === DATE_YEARMONTH ? LCTYPE.SYEARMONTH
                        : kinds === DATE_MONTHDAY ? LCTYPE.SMONTHDAY : LCTYPE.SSHORTDATE)) ?? '');
        const names = calendarNamesOf(record);
        const text = date ? renderDate(picture, when, names)
            : renderTime(picture, when, names, flags);
        return writeAnswer(text, buffer, count, wide, page);
    };

    /**
     * GetNumberFormat or GetCurrencyFormat, at either width:
     *
     *     int GetNumberFormatA/W(LCID, DWORD dwFlags, LPCTSTR lpValue,
     *         const NUMBERFMT *lpFormat, LPTSTR lpNumberStr, int cchNumber)
     *
     * The flags are LOCALE_NOUSEROVERRIDE alone, which cannot come with a
     * picture of the caller's; there is no user to override anything, so
     * otherwise they change nothing.
     *
     * @param {string} sig
     * @param {boolean} wide @param {boolean} currency
     */
    const amountFormat = (sig, wide, currency)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [locale, flags, value, format, buffer, count])=>{
            const record = localeOf(locale >>> 0);
            if (record === null || ((buffer >>> 0) === 0 && (count | 0) !== 0))
            {
                return refuse(ERROR_INVALID_PARAMETER);
            }
            if ((format >>> 0) !== 0 && (flags >>> 0) !== 0)
            {
                return refuse(ERROR_INVALID_FLAGS);
            }
            const picture = numberPicture(wholeAddress(format), wide, currency, record,
                flags >>> 0);
            const text = picture && formatNumber(
                (wide ? readWideSpan : readAnsiSpan)(wholeAddress(value), -1), picture, currency);
            return text === null ? refuse(ERROR_INVALID_PARAMETER)
                : writeAnswer(text, wholeAddress(buffer), count | 0, wide,
                    record.ansi || ANSI_CODE_PAGE);
        },
    });

    const table = {
        GetACP: { sig: 'UINT GetACP(VOID)', handler: ()=>ANSI_CODE_PAGE },

        /**
         * One locale, and it is the one the code pages above describe. A build
         * claiming a locale whose code page it does not carry would convert text
         * one way and format it another.
         */
        GetUserDefaultLCID: { sig: 'LCID GetUserDefaultLCID(VOID)', handler: ()=>LCID_EN_US },

        /**
         * The nation of the one locale installed, the United States; any other
         * class is GEOID_NOT_AVAILABLE.
         */
        GetUserGeoID: {
            sig: 'GEOID GetUserGeoID(GEOCLASS GeoClass)',
            /** @param {number[]} args */
            handler: ([geoClass])=>
                ((geoClass >>> 0) === GEOCLASS_NATION ? GEOID_UNITED_STATES : -1),
        },
        GetSystemDefaultLCID: { sig: 'LCID GetSystemDefaultLCID(void)', handler: ()=>LCID_EN_US },
        GetThreadLocale: { sig: 'LCID GetThreadLocale(void)', handler: threadLocale },

        /**
         * The calling thread's locale, as GetThreadLocale answers it from then
         * on; the default placeholders are the one locale there is. Text is
         * still formatted as that one locale, the only one this system has
         * the data of.
         */
        SetThreadLocale: {
            sig: 'BOOL SetThreadLocale(LCID Locale)',
            /** @param {number[]} args */
            handler: ([locale])=>{
                const asked = wholeAddress(locale);
                if (localeOf(asked) === null)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const thread = host.callerThread?.() ?? null;
                const value = isDefault(asked) ? LCID_EN_US : asked;
                threadLocales.set(thread, value === LCID_EN_US ? undefined : value);
                return 1;
            },
        },

        /**
         * A placeholder for "the default" becomes the user's locale, and a
         * language's neutral LCID -- without a sort of its own -- the locale
         * Windows stands for it; any other LCID is already itself.
         */
        ConvertDefaultLocale: {
            sig: 'LCID ConvertDefaultLocale(LCID Locale)',
            /** @param {number[]} args */
            handler: ([locale])=>{
                const asked = wholeAddress(locale);
                if (isDefault(asked))
                {
                    return LCID_EN_US;
                }
                const found = (asked >>> 16) === 0 ? localeByLcid(asked) : null;
                return found !== null && found.neutral ? found.specific : asked;
            },
        },

        /**
         * The locale's name with its terminator, the room it needs when asked
         * with none: the defaults are this machine's, the invariant locale's
         * name is empty, and a language's neutral LCID is its language alone
         * with LOCALE_ALLOW_NEUTRAL_NAMES -- its default region's without.
         */
        LCIDToLocaleName: {
            sig: 'int LCIDToLocaleName(LCID Locale, LPWSTR lpName, int cchName, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([locale, buffer, room, flags])=>{
                const name = localeTagOf(locale >>> 0,
                    ((flags >>> 0) & LOCALE_ALLOW_NEUTRAL_NAMES) !== 0);
                if (name === null)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((room | 0) === 0)
                {
                    return name.length + 1;
                }
                if ((room | 0) < name.length + 1 || wholeAddress(buffer) === 0)
                {
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.setText(wholeAddress(buffer), name, true);
                return name.length + 1;
            },
        },

        /**
         * 0 for a name no locale has; a neutral name is its default locale's
         * LCID unless LOCALE_ALLOW_NEUTRAL_NAMES asks for its own.
         */
        LocaleNameToLCID: {
            sig: 'LCID LocaleNameToLCID(LPCWSTR lpName, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([name, flags])=>{
                if (wholeAddress(name) === 0)
                {
                    return LCID_EN_US;
                }
                const asked = guest.text(wholeAddress(name), true,
                    host.stringLength(wholeAddress(name), 2) * 2, true);
                if (asked === '')
                {
                    return LOCALE_INVARIANT;
                }
                if (asked.toLowerCase() === '!x-sys-default-locale')
                {
                    return LCID_EN_US;
                }
                const lcid = lcidOfName(asked, ((flags >>> 0) & LOCALE_ALLOW_NEUTRAL_NAMES) !== 0);
                if (lcid === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                }
                return lcid;
            },
        },

        /**
         * Whether a locale has the name, a neutral one ("en") included; the
         * empty name is the invariant locale's, and NULL names none.
         */
        IsValidLocaleName: {
            sig: 'BOOL IsValidLocaleName(LPCWSTR lpLocaleName)',
            /** @param {number[]} args */
            handler: ([name])=>{
                if (wholeAddress(name) === 0)
                {
                    return 0;
                }
                const asked = guest.text(wholeAddress(name), true,
                    host.stringLength(wholeAddress(name), 2) * 2, true);
                return asked === '' || lcidOfName(asked, true) !== 0 ? 1 : 0;
            },
        },

        GetUserDefaultLangID: {
            sig: 'LANGID GetUserDefaultLangID(VOID)',
            handler: ()=>LANGID_EN_US,
        },

        GetSystemDefaultLangID: {
            sig: 'LANGID GetSystemDefaultLangID(VOID)',
            handler: ()=>LANGID_EN_US,
        },

        /**
         * The language the system's own resources are in, which here is the
         * only one there is: a program that picks its strings by this must
         * land on the same table it picks its formats by. It is the loader's,
         * the one a resource lookup naming no language prefers.
         */
        GetSystemDefaultUILanguage: {
            sig: 'LANGID GetSystemDefaultUILanguage(VOID)',
            handler: ()=>UI_LANGUAGE,
        },

        /**
         * The user's choice of the same, and there is one language to choose:
         * a locale lookup by it answers what one by the user's LCID does, as
         * Wine's kernel32 locale tests (test_GetLocaleInfoA,
         * test_ConvertDefaultLocale) require of the pair.
         */
        GetUserDefaultUILanguage: {
            sig: 'LANGID GetUserDefaultUILanguage(VOID)',
            handler: ()=>UI_LANGUAGE,
        },

        GetSystemPreferredUILanguages: {
            sig: 'BOOL GetSystemPreferredUILanguages(DWORD dwFlags, PULONG pulNumLanguages, '
                + 'PZZWSTR pwszLanguagesBuffer, PULONG pcchLanguagesBuffer)',
            /** @param {number[]} args */
            handler: args=>asBool(systemLanguages(args)),
            natives: {
                /**
                 * The same, with a second argument that
                 *     changes nothing.
                 */
                RtlGetSystemPreferredUILanguages: {
                    sig: 'NTSTATUS RtlGetSystemPreferredUILanguages(DWORD, ULONG, PULONG, '
                        + 'PZZWSTR, PULONG)',
                    /** @param {number[]} args */
                    handler: ([flags, , count, buffer, size])=>
                        asStatus(systemLanguages([flags, count, buffer, size])),
                },
            },
        },

        GetUserPreferredUILanguages: {
            sig: 'BOOL GetUserPreferredUILanguages(DWORD dwFlags, PULONG pulNumLanguages, '
                + 'PZZWSTR pwszLanguagesBuffer, PULONG pcchLanguagesBuffer)',
            /** @param {number[]} args */
            handler: args=>asBool(userLanguages(args)),
            natives: {
                RtlGetUserPreferredUILanguages: {
                    sig: 'NTSTATUS RtlGetUserPreferredUILanguages(DWORD, ULONG, PULONG, PZZWSTR, '
                        + 'PULONG)',
                    /** @param {number[]} args */
                    handler: ([flags, , count, buffer, size])=>
                        asStatus(userLanguages([flags, count, buffer, size])),
                },
            },
        },

        GetThreadPreferredUILanguages: {
            sig: 'BOOL GetThreadPreferredUILanguages(DWORD dwFlags, PULONG pulNumLanguages, '
                + 'PZZWSTR pwszLanguagesBuffer, PULONG pcchLanguagesBuffer)',
            /** @param {number[]} args */
            handler: args=>asBool(threadPreferred(args)),
            natives: {
                RtlGetThreadPreferredUILanguages: {
                    sig: 'NTSTATUS RtlGetThreadPreferredUILanguages(DWORD, PULONG, PZZWSTR, '
                        + 'PULONG)',
                    /** @param {number[]} args */
                    handler: args=>asStatus(threadPreferred(args)),
                },
            },
        },

        /**
         * The languages of the list this machine knows, each once and five at
         * most, become the thread's; a list naming none of them is refused, and
         * no list or an empty one clears what the thread had.
         */
        SetThreadPreferredUILanguages: {
            sig: 'BOOL SetThreadPreferredUILanguages(DWORD dwFlags, '
                + 'PCZZWSTR pwszLanguagesBuffer, PULONG pulNumLanguages)',
            /** @param {number[]} args */
            handler: ([flags, list, count])=>{
                const asked = flags >>> 0;
                if (!namingFlags(asked, MUI_LANGUAGE_ID | MUI_LANGUAGE_NAME | MUI_FILTERS))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const named = [];
                for (let at = wholeAddress(list), length; at !== 0
                    && (length = host.stringLength(at, 2)) !== 0; at += (length + 1) * 2)
                {
                    named.push(guest.text(at, true, length * 2, true));
                }
                const state = languagesOf();
                const known = [...new Set(named.map(text=>languageOf(text, asked)))]
                    .filter(id=>id !== 0).slice(0, THREAD_LANGUAGE_LIMIT);
                if (named.length !== 0 && known.length === 0)
                {
                    host.setLastError(ERROR_GEN_FAILURE);
                    return 0;
                }
                state.languages = known;
                state.ui = 0;
                if (known.length !== 0 && wholeAddress(count) !== 0)
                {
                    guest.set32(wholeAddress(count), known.length);
                }
                return 1;
            },
        },

        /**
         * The language SetThreadUILanguage gave the thread, else the first it
         * prefers, else the user's.
         */
        GetThreadUILanguage: {
            sig: 'LANGID GetThreadUILanguage(void)',
            handler: ()=>{
                const { ui, languages } = languagesOf();
                return ui || (languages[0] ?? UI_LANGUAGE);
            },
        },

        /**
         * Takes the language as the thread's and answers it; zero changes
         * nothing and answers the thread's language as it stands.
         */
        SetThreadUILanguage: {
            sig: 'LANGID SetThreadUILanguage(LANGID LangId)',
            /** @param {number[]} args */
            handler: ([language])=>{
                const state = languagesOf();
                if ((language & 0xffff) !== 0)
                {
                    state.ui = language & 0xffff;
                }
                return state.ui || (state.languages[0] ?? UI_LANGUAGE);
            },
        },

        /**
         * Only the pages this build can actually convert. Claiming one it cannot
         * would have a caller select it and then get default characters back for
         * every byte, which looks like corrupt data rather than a refusal.
         */
        IsValidCodePage: {
            sig: 'BOOL IsValidCodePage(UINT CodePage)',
            /** @param {number[]} args */
            handler: ([page])=>(isCarried(pageOf(page)) ? 1 : 0),
        },

        /**
         * The one locale, plus the two selectors that name it indirectly. A
         * caller enumerating locales checks each against this.
         */
        IsValidLocale: {
            sig: 'BOOL IsValidLocale(LCID Locale, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([locale])=>isOurLocale(locale >>> 0) ? 1 : 0,
        },

        /**
         * Windows knows seventeen language groups (LGRPID_WESTERN_EUROPE to
         * LGRPID_ARMENIAN); of them the one locale's, Western Europe and the
         * United States, is the one installed.
         */
        IsValidLanguageGroup: {
            sig: 'BOOL IsValidLanguageGroup(LGRPID LanguageGroup, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([id, flags])=>{
                if ((flags >>> 0) !== LGRPID_INSTALLED && (flags >>> 0) !== LGRPID_SUPPORTED)
                {
                    return refuse(ERROR_INVALID_FLAGS);
                }
                return (flags >>> 0) === LGRPID_INSTALLED
                    ? Number((id >>> 0) === LGRPID_WESTERN_EUROPE)
                    : Number((id >>> 0) >= 1 && (id >>> 0) <= LGRPID_ARMENIAN);
            },
        },

        /**
         * Only in a double-byte page; never in the machine's own two, which
         * are single-byte -- a caller told otherwise would skip the byte after.
         */
        IsDBCSLeadByteEx: {
            sig: 'BOOL IsDBCSLeadByteEx(UINT CodePage, BYTE TestChar)',
            /** @param {number[]} args */
            handler: ([page, byte])=>(codePage(pageOf(page))?.isLead(byte) ? 1 : 0),
        },

        /**
         * Windows' word sort (`collation.js`), the text read in the locale's
         * ANSI page. The answers are 1, 2 and 3 rather than the -1, 0 and 1
         * every other comparison in the world uses -- a caller subtracts 2 to
         * get the familiar sign, and 0 here means the call failed.
         */
        CompareStringA: {
            sig: 'int CompareStringA(LCID, DWORD dwCmpFlags, LPCSTR, int, LPCSTR, int)',
            /** @param {number[]} args */
            handler: ([locale, flags, first, firstLength, second, secondLength])=>{
                const record = localeOf(locale >>> 0);
                if (record === null)
                {
                    return refuse(ERROR_INVALID_PARAMETER);
                }
                const page = ((flags >>> 0) & LOCALE_USE_CP_ACP) !== 0 ? ANSI_CODE_PAGE
                    : record.ansi || ANSI_CODE_PAGE;
                return compareSpans(flags >>> 0, COMPARE_FLAGS & ~SORT_DIGITSASNUMBERS,
                    wholeAddress(first), firstLength | 0, wholeAddress(second), secondLength | 0, 1,
                    page);
            },
        },

        CompareStringW: {
            sig: 'int CompareStringW(LCID, DWORD, LPCWSTR, int, LPCWSTR, int)',
            /** @param {number[]} args */
            handler: ([locale, flags, first, firstLength, second, secondLength])=>(
                localeOf(locale >>> 0) === null ? refuse(ERROR_INVALID_PARAMETER)
                    : compareSpans(flags >>> 0, COMPARE_FLAGS, wholeAddress(first), firstLength | 0,
                        wholeAddress(second), secondLength | 0, 2, 0)),
        },

        CompareStringEx: {
            sig: 'int CompareStringEx(LPCWSTR lpLocaleName, DWORD dwCmpFlags, LPCWCH, int, '
                + 'LPCWCH, int, LPNLSVERSIONINFO, LPVOID lpReserved, LPARAM lParam)',
            /** @param {number[]} args */
            handler: ([name, flags, first, firstLength, second, secondLength])=>(
                localeOfName(wholeAddress(name)) === null ? refuse(ERROR_INVALID_PARAMETER)
                    : compareSpans(flags >>> 0, COMPARE_FLAGS, wholeAddress(first), firstLength | 0,
                        wholeAddress(second), secondLength | 0, 2, 0)),
        },

        /**
         * Code unit by code unit, NUL included; ignoring case upper-cases
         * both first, as Windows' ordinal comparisons do.
         */
        CompareStringOrdinal: {
            sig: 'int CompareStringOrdinal(LPCWCH lpString1, int cchCount1, LPCWCH lpString2, '
                + 'int cchCount2, BOOL bIgnoreCase)',
            natives: {
                /**
                 * WCHAR RtlUpcaseUnicodeChar(WCHAR Source) and its downcase
                 * twin: the one-to-one case table, a character whose other
                 * case is longer than one unit left as it is.
                 */
                RtlUpcaseUnicodeChar: {
                    sig: 'WCHAR RtlUpcaseUnicodeChar(WCHAR Source)',
                    /** @param {number[]} args */
                    handler: ([unit])=>upcaseUnit(unit & 0xffff),
                },
                RtlDowncaseUnicodeChar: {
                    sig: 'WCHAR RtlDowncaseUnicodeChar(WCHAR SourceCharacter)',
                    /** @param {number[]} args */
                    handler: ([unit])=>downcaseUnit(unit & 0xffff),
                },
            },
            /** @param {number[]} args */
            handler: ([first, firstLength, second, secondLength, ignoreCase])=>{
                if (wholeAddress(first) === 0 || wholeAddress(second) === 0
                    || (ignoreCase >>> 0) > 1)
                {
                    return refuse(ERROR_INVALID_PARAMETER);
                }
                const upper = (/** @type {string} */ text)=>((ignoreCase >>> 0) === 0 ? text
                    : foldName(text));
                const left = upper(readWideCounted(wholeAddress(first), firstLength | 0));
                const right = upper(readWideCounted(wholeAddress(second), secondLength | 0));
                for (let at = 0; at < Math.min(left.length, right.length); at++)
                {
                    if (left.charCodeAt(at) !== right.charCodeAt(at))
                    {
                        return left.charCodeAt(at) < right.charCodeAt(at)
                            ? CSTR_LESS_THAN : CSTR_GREATER_THAN;
                    }
                }
                return Math.sign(left.length - right.length) + 2;
            },
        },

        GetLocaleInfoA: {
            sig: 'int GetLocaleInfoA(LCID Locale, LCTYPE LCType, LPSTR lpLCData, int cchData)',
            /** @param {number[]} args */
            handler: ([locale, type, buffer, count])=>localeInfo(
                locale >>> 0, type >>> 0, wholeAddress(buffer), count | 0, false),
        },

        SetLocaleInfoA: {
            sig: 'BOOL SetLocaleInfoA(LCID Locale, LCTYPE LCType, LPCSTR lpLCData)',
            /** @param {number[]} args */
            handler: ([locale, type, data])=>setLocaleInfo(locale >>> 0, type >>> 0,
                wholeAddress(data) === 0 ? null : readAnsiSpan(wholeAddress(data), -1)),
        },

        SetLocaleInfoW: {
            sig: 'BOOL SetLocaleInfoW(LCID Locale, LCTYPE LCType, LPCWSTR lpLCData)',
            /** @param {number[]} args */
            handler: ([locale, type, data])=>setLocaleInfo(locale >>> 0, type >>> 0,
                wholeAddress(data) === 0 ? null : readWideSpan(wholeAddress(data), -1)),
        },

        GetLocaleInfoW: {
            sig: 'int GetLocaleInfoW(LCID Locale, LCTYPE LCType, LPWSTR lpLCData, int cchData)',
            /** @param {number[]} args */
            handler: ([locale, type, buffer, count])=>localeInfo(
                locale >>> 0, type >>> 0, wholeAddress(buffer), count | 0, true),
        },

        /**
         * The one locale, as the eight hex digits of its LCID, to the callback;
         * none for LCID_ALTERNATE_SORTS, en-US having no other sort. A C runtime
         * picks its locale from what this hands out, and a program that read
         * the old failure as no locale at all looked for one for ever.
         */
        EnumSystemLocalesA: {
            sig: 'BOOL EnumSystemLocalesA/W(LOCALE_ENUMPROCA/W lpLocaleEnumProc, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([proc, flags])=>enumerateFormats(proc, systemLocales(flags), false),
        },
        EnumSystemLocalesW: {
            sig: 'BOOL EnumSystemLocalesA/W(LOCALE_ENUMPROCA/W lpLocaleEnumProc, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([proc, flags])=>enumerateFormats(proc, systemLocales(flags), true),
        },

        /**
         * The locale's short dates (also for no kind at all), long dates or
         * year-and-month pictures, to the callback one at a time as
         * EnumTimeFormats hands out times; any other kind is ERROR_INVALID_FLAGS.
         */
        EnumDateFormatsA: {
            sig: 'BOOL EnumDateFormatsA/W(DATEFMT_ENUMPROCA/W lpDateFmtEnumProc, LCID Locale, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([proc, , flags])=>enumerateDateFormats(proc, flags >>> 0, false),
        },
        EnumDateFormatsW: {
            sig: 'BOOL EnumDateFormatsA/W(DATEFMT_ENUMPROCA/W lpDateFmtEnumProc, LCID Locale, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([proc, , flags])=>enumerateDateFormats(proc, flags >>> 0, true),
        },

        /**
         * Three arguments, and the callback takes the format alone:
         * EnumTimeFormatsEx is the form with an lParam. Popping a fourth
         * argument moved the caller's stack four bytes a call, and a program
         * that enumerated twice returned to nowhere.
         *
         * The locale's time formats, handed to the program's callback one at a
         * time until it answers zero, then the answer (nonzero) returned. The
         * format travels as an ANSI or wide string in guest memory allocated
         * for it, freed after the call. A null callback, or a build without
         * the bridge to call into, is a failure rather than a silent no-op.
         */
        EnumTimeFormatsA: {
            sig: 'BOOL EnumTimeFormatsA/W(TIMEFMT_ENUMPROCA/W lpTimeFmtProc, LCID Locale, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([proc, , flags])=>((flags >>> 0) & ~LOCALE_USE_CP_ACP) !== 0
                ? refuse(ERROR_INVALID_FLAGS) : enumerateFormats(proc, TIME_FORMATS, false),
        },
        EnumTimeFormatsW: {
            sig: 'BOOL EnumTimeFormatsA/W(TIMEFMT_ENUMPROCA/W lpTimeFmtProc, LCID Locale, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([proc, , flags])=>{
                const kind = (flags >>> 0) & ~LOCALE_USE_CP_ACP;
                return kind !== 0 && kind !== TIME_NOSECONDS ? refuse(ERROR_INVALID_FLAGS)
                    : enumerateFormats(proc, kind === 0 ? TIME_FORMATS : SHORT_TIME_FORMATS, true);
            },
        },

        /** GetDateFormatA/W and GetTimeFormatA/W: see whenFormat. */
        GetDateFormatA: whenFormat('int GetDateFormatA(LCID, DWORD dwFlags, const SYSTEMTIME *, '
            + 'LPCTSTR lpFormat, LPTSTR lpDateStr, int cchDate)', false, true),
        GetDateFormatW: whenFormat('int GetDateFormatW(LCID, DWORD dwFlags, const SYSTEMTIME *, '
            + 'LPCTSTR lpFormat, LPTSTR lpDateStr, int cchDate)', true, true),
        GetTimeFormatA: whenFormat('int GetTimeFormatA(LCID Locale, DWORD dwFlags, '
            + 'const SYSTEMTIME *lpTime, LPCSTR lpFormat, LPSTR lpTimeStr, '
            + 'int cchTime)', false, false),
        GetTimeFormatW: whenFormat('int GetTimeFormatW(LCID Locale, DWORD dwFlags, '
            + 'const SYSTEMTIME *lpTime, LPCWSTR lpFormat, LPWSTR lpTimeStr, '
            + 'int cchTime)', true, false),

        /** GetNumberFormatA/W and GetCurrencyFormatA/W: see amountFormat. */
        GetNumberFormatA: amountFormat('int GetNumberFormatA(LCID, DWORD dwFlags, '
            + 'LPCTSTR lpValue, const NUMBERFMT *lpFormat, LPTSTR lpNumberStr, '
            + 'int cchNumber)', false, false),
        GetNumberFormatW: amountFormat('int GetNumberFormatW(LCID, DWORD dwFlags, '
            + 'LPCTSTR lpValue, const NUMBERFMT *lpFormat, LPTSTR lpNumberStr, '
            + 'int cchNumber)', true, false),
        GetCurrencyFormatA: amountFormat('int GetCurrencyFormatA(LCID Locale, DWORD dwFlags, '
            + 'LPCSTR lpValue, const CURRENCYFMTA *lpFormat, LPSTR lpCurrencyStr, '
            + 'int cchCurrency)', false, true),
        GetCurrencyFormatW: amountFormat('int GetCurrencyFormatW(LCID Locale, DWORD dwFlags, '
            + 'LPCWSTR lpValue, const CURRENCYFMTW *lpFormat, LPWSTR lpCurrencyStr, '
            + 'int cchCurrency)', true, true),

        GetOEMCP: { sig: 'UINT GetOEMCP(VOID)', handler: ()=>OEM_CODE_PAGE },

        /** The ANSI page's own answer, which is never. */
        IsDBCSLeadByte: {
            sig: 'BOOL IsDBCSLeadByte(BYTE TestChar)',
            handler: ()=>0,
        },

        GetCPInfo: {
            sig: 'BOOL GetCPInfo(UINT CodePage, LPCPINFO lpCPInfo)',
            /** @param {number[]} args */
            handler: ([page, info])=>pageInfo(page, wholeAddress(info), null),
        },

        /**
         * CPINFO, then the Unicode default character, the page's number and
         * its name.
         */
        GetCPInfoExA: {
            sig: 'BOOL GetCPInfoExA/W(UINT CodePage, DWORD dwFlags, LPCPINFOEX lpCPInfoEx)',
            /** @param {number[]} args */
            handler: ([page, , info])=>pageInfo(page, wholeAddress(info), false),
        },
        GetCPInfoExW: {
            sig: 'BOOL GetCPInfoExA/W(UINT CodePage, DWORD dwFlags, LPCPINFOEX lpCPInfoEx)',
            /** @param {number[]} args */
            handler: ([page, , info])=>pageInfo(page, wholeAddress(info), true),
        },

        MultiByteToWideChar: {
            sig: 'int MultiByteToWideChar(UINT CodePage, DWORD dwFlags, LPCCH lpMultiByteStr, '
                + 'int cbMultiByte, LPWSTR lpWideCharStr, int cchWideChar)',
            /** @param {number[]} args */
            handler: ([page, flags, source, sourceBytes, destination, destinationChars])=>{
                const resolved = pageOf(page);
                // A NULL source is refused before it is measured: measuring
                // reads it, and a read of address zero is a fault where
                // Windows answers with an error code. A negative destination
                // size is refused with it, before anything is written: unlike
                // the source's, it has no "up to the terminator" meaning.
                const span = wholeAddress(source) === 0
                    ? { length: 0 } : sourceSpan(wholeAddress(source), anyNegative(sourceBytes), 1);
                if (span.length === 0 || (destinationChars | 0) < 0 || resolved > 0xffff
                    || (wholeAddress(destination) === 0 && (destinationChars | 0) !== 0))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((flags & ~MB_FLAGS) !== 0 || (flags !== 0 && takesNoFlags(resolved)))
                {
                    host.setLastError(ERROR_INVALID_FLAGS);
                    return 0;
                }
                // Decoded whole before the text is written, an overlap included.
                const raw = guestInput(guest, wholeAddress(source), span.length);
                let text;
                let invalid = false;
                if (resolved === CP_UTF8)
                {
                    // With MB_ERR_INVALID_CHARS a malformed sequence fails the
                    // call rather than becoming U+FFFD, measuring included; the
                    // text is written all the same, U+FFFD and all.
                    const decoded = textFromUtf8(raw);
                    invalid = decoded.unmapped && (flags & MB_ERR_INVALID_CHARS) !== 0;
                    text = decoded.text;
                }
                else if (resolved === CP_UTF7)
                {
                    text = decodeUtf7(raw);
                }
                else
                {
                    const carried = codePage(resolved);
                    const decoded = carried === null ? decodeSingleByte(raw, resolved)
                        : carried.decode(raw, (flags & MB_ERR_INVALID_CHARS) !== 0);
                    if (decoded === null)
                    {
                        host.setLastError(ERROR_NO_UNICODE_TRANSLATION);
                        return 0;
                    }
                    text = decoded;
                }

                // Zero is the measuring call, and it must not write.
                if ((destinationChars | 0) === 0)
                {
                    return invalid ? noTranslation() : text.length;
                }
                // A destination too small is filled as far as it goes and then
                // reported as too small. Both halves are the contract: a
                // program that sized a buffer from the measuring call less the
                // terminator -- a BSTR, whose own terminator sits past its
                // length -- reads the converted text back after the failure,
                // and nothing written leaves it holding an empty string.
                if (text.length > (destinationChars | 0))
                {
                    guest.setText(wholeAddress(destination), text, true, destinationChars | 0,
                        false);
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.setText(wholeAddress(destination), text, true, Infinity, false);
                return invalid ? noTranslation() : text.length;
            },
        },

        WideCharToMultiByte: {
            sig: 'int WideCharToMultiByte(UINT CodePage, DWORD dwFlags, LPCWCH lpWideCharStr, '
                + 'int cchWideChar, LPSTR lpMultiByteStr, int cbMultiByte, LPCCH lpDefaultChar, '
                + 'LPBOOL lpUsedDefaultChar)',
            /** @param {number[]} args */
            handler(args){
                const [page, flags, source, sourceChars, destination, destinationBytes] = args;
                const usedDefaultOut = wholeAddress(args[7]);
                const resolved = pageOf(page);
                const span = (source >>> 0) === 0
                    ? { length: 0 } : sourceSpan(source >>> 0, anyNegative(sourceChars), 2);
                // A destination of NULL is only the measuring call's, with a
                // size of zero; UTF-7 and the symbol page have no default
                // character to report or replace with.
                if (span.length === 0 || (destinationBytes | 0) < 0 || resolved > 0xffff
                    || ((destination >>> 0) === 0 && (destinationBytes | 0) !== 0)
                    || ((resolved === CP_UTF7 || resolved === CP_SYMBOL)
                        && (wholeAddress(args[6]) !== 0 || usedDefaultOut !== 0)))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((flags & ~WC_FLAGS) !== 0 || (flags !== 0 && takesNoFlags(resolved)))
                {
                    host.setLastError(ERROR_INVALID_FLAGS);
                    return 0;
                }
                const text = guest.text(wholeAddress(source), true, span.length * 2, true);
                // Half a surrogate pair is no character: WC_ERR_INVALID_CHARS
                // fails on it, the text written all the same with U+FFFD.
                const invalid = resolved === CP_UTF8 && (flags & WC_ERR_INVALID_CHARS) !== 0
                    && utf8FromUnits(Array.from({ length: text.length },
                        (_, at)=>text.charCodeAt(at))).unmapped;
                const encoded = encodeIn(resolved, text, flags, wholeAddress(args[6]));
                const room = destinationBytes | 0;
                const short = room !== 0 && encoded.bytes.length > room;
                const written = short ? encoded.fit(room) : encoded.bytes.length;

                // What was written is what the answer is about: a buffer that
                // ends before the character the page lacks never used it.
                if (usedDefaultOut !== 0)
                {
                    guest.set32(usedDefaultOut, encoded.usedDefault(written) ? 1 : 0);
                }
                if (room === 0)
                {
                    return invalid ? noTranslation() : encoded.bytes.length;
                }
                // Filled as far as it goes, for the reason MultiByteToWideChar
                // gives -- but never with half a character.
                if (short)
                {
                    guest.setBytes(wholeAddress(destination), encoded.bytes.subarray(0, written));
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.setBytes(wholeAddress(destination), encoded.bytes);
                return invalid ? noTranslation() : encoded.bytes.length;
            },
        },

        GetStringTypeA: {
            sig: 'BOOL GetStringTypeA(LCID Locale, DWORD dwInfoType, LPCSTR lpSrcStr, '
                + 'int cchSrc, LPWORD lpCharType)',
            /** @param {number[]} args */
            handler: ([locale, infoType, source, count, types])=>{
                void locale;
                if (!isStringType(infoType >>> 0) || wholeAddress(source) === 0
                    || wholeAddress(types) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const span = sourceSpan(wholeAddress(source), count, 1);
                const text = guest.text(wholeAddress(source), false, span.length, true);
                guest.setBytes(wholeAddress(types),
                    bytesOfUnits(/** @type {Uint16Array} */ (stringType(infoType >>> 0, text))));
                return 1;
            },
        },

        /**
         * Four arguments, not five: the W form has no locale, which is the one
         * place these two disagree about their own shape.
         */
        GetStringTypeW: {
            sig: 'BOOL GetStringTypeW(DWORD dwInfoType, LPCWCH lpSrcStr, int cchSrc, '
                + 'LPWORD lpCharType)',
            /** @param {number[]} args */
            handler: ([infoType, source, count, types])=>{
                if (!isStringType(infoType >>> 0) || wholeAddress(source) === 0
                    || wholeAddress(types) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const span = sourceSpan(wholeAddress(source), count, 2);
                const text = guest.text(wholeAddress(source), true, span.length * 2, true);
                guest.setBytes(wholeAddress(types),
                    bytesOfUnits(/** @type {Uint16Array} */ (stringType(infoType >>> 0, text))));
                return 1;
            },
        },

        /** LCMapStringW's answer over the text in the locale's ANSI page. */
        LCMapStringA: {
            sig: 'int LCMapStringA(LCID Locale, DWORD dwMapFlags, LPCSTR lpSrcStr, int cchSrc, '
                + 'LPSTR lpDestStr, int cchDest)',
            /** @param {number[]} args */
            handler: ([locale, flags, source, sourceChars, destination, destinationChars])=>{
                const record = localeOf(locale >>> 0);
                return record === null ? refuse(ERROR_INVALID_PARAMETER)
                    : mapString(record, flags >>> 0, wholeAddress(source), sourceChars | 0,
                        wholeAddress(destination), destinationChars | 0, false);
            },
        },

        LCMapStringW: {
            sig: 'int LCMapStringW(LCID Locale, DWORD dwMapFlags, LPCWSTR lpSrcStr, int cchSrc, '
                + 'LPWSTR lpDestStr, int cchDest)',
            /** @param {number[]} args */
            handler: ([locale, flags, source, sourceChars, destination, destinationChars])=>{
                const record = localeOf(locale >>> 0);
                return record === null ? refuse(ERROR_INVALID_PARAMETER)
                    : mapString(record, flags >>> 0, wholeAddress(source), sourceChars | 0,
                        wholeAddress(destination), destinationChars | 0, true);
            },
        },

        LCMapStringEx: {
            sig: 'int LCMapStringEx(LPCWSTR lpLocaleName, DWORD dwMapFlags, LPCWSTR lpSrcStr, '
                + 'int cchSrc, LPWSTR lpDestStr, int cchDest, LPNLSVERSIONINFO, '
                + 'LPVOID lpReserved, LPARAM sortHandle)',
            /** @param {number[]} args */
            handler: ([name, flags, source, sourceChars, destination, destinationChars])=>{
                // Only case and sort keys are a locale's; kana and widths are
                // mapped whatever the name.
                const record = localeOfName(wholeAddress(name))
                    ?? ((flags & (LCMAP_TITLECASE | LCMAP_SORTKEY)) === 0 ? MACHINE_LOCALE : null);
                return record === null ? refuse(ERROR_INVALID_PARAMETER)
                    : mapString(record, flags >>> 0, wholeAddress(source), sourceChars | 0,
                        wholeAddress(destination), destinationChars | 0, true);
            },
        },

        /** FoldStringA/W: see foldString. */
        FoldStringA: foldString(false),
        FoldStringW: foldString(true),

        /** EnumCalendarInfoA/W and EnumCalendarInfoExA/W: see calendarInfo. */
        /** The language's name (`languages.js`), version.dll's call as well. */
        VerLanguageNameA: verLanguageName(guest.setText, false),
        VerLanguageNameW: verLanguageName(guest.setText, true),

        /**
         * The one UI language, to the callback with lParam after it: as its
         * LANGID in four hex digits, or with MUI_LANGUAGE_NAME as its name.
         * The call succeeds whatever the callback answers, as Windows' does;
         * a missing callback is a bad parameter before a bad flag is looked at.
         */
        EnumUILanguagesA: enumUILanguages(false),
        EnumUILanguagesW: enumUILanguages(true),

        /**
         * The Gregorian calendar's answers (CALENDAR_INFO), with the two-call
         * protocol of GetLocaleInfo; CAL_RETURN_NUMBER puts a number's value
         * in lpValue instead and answers a DWORD's size in characters of the
         * form asked. Another calendar is not this locale's.
         */
        GetCalendarInfoA: calendarValue(false),
        GetCalendarInfoW: calendarValue(true),

        /**
         * The machine's own location (GetUserGeoID) by the nine types
         * Windows XP answers: zero room asks the size, terminator counted;
         * too little gets what fits and ERROR_INSUFFICIENT_BUFFER. Time zones
         * and official languages are answered with nothing, as Windows
         * answers them, and a type past those is a bad flag.
         */
        GetGeoInfoA: geoInfo(false),
        GetGeoInfoW: geoInfo(true),

        EnumCalendarInfoA: calendarInfo('BOOL EnumCalendarInfoA(CALINFO_ENUMPROC, LCID, '
            + 'CALID Calendar, CALTYPE)', false, false),
        EnumCalendarInfoW: calendarInfo('BOOL EnumCalendarInfoW(CALINFO_ENUMPROC, LCID, '
            + 'CALID Calendar, CALTYPE)', true, false),
        EnumCalendarInfoExA: calendarInfo('BOOL EnumCalendarInfoExA('
            + 'CALINFO_ENUMPROCEXA lpCalInfoEnumProcEx, LCID Locale, CALID Calendar, '
            + 'CALTYPE CalType)', false, true),
        EnumCalendarInfoExW: calendarInfo('BOOL EnumCalendarInfoExW('
            + 'CALINFO_ENUMPROCEXW lpCalInfoEnumProcEx, LCID Locale, CALID Calendar, '
            + 'CALTYPE CalType)', true, true),

        /**
         * EnumDateFormatsW by the locale's name, the callback given the
         * calendar's number and the caller's lParam after each picture.
         */
        EnumDateFormatsExEx: {
            sig: 'BOOL EnumDateFormatsExEx(DATEFMT_ENUMPROCEXEX lpDateFmtEnumProcExEx, '
                + 'LPCWSTR lpLocaleName, DWORD dwFlags, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>(localeOfName(wholeAddress(args[1])) === null
                ? refuse(ERROR_INVALID_PARAMETER)
                : enumerateDateFormats(args[0], args[2] >>> 0, true,
                    [CAL_GREGORIAN, /** @type {number} */ (forwarded(args, 3, true))])),
        },
    };

    /**
     * A name-based call made through its LCID form: the locale the name
     * names, or ERROR_INVALID_PARAMETER for one this machine does not have.
     *
     * @param {number} name @param {(lcid: number) => number | Promise<number>} answer
     */
    const byName = (name, answer)=>{
        const record = localeOfName(name >>> 0);
        return record === null ? refuse(ERROR_INVALID_PARAMETER) : answer(record.lcid);
    };

    /**
     * The best specific locale for a name: itself, its language's default
     * region for a neutral one, the language's for a tag of a region this
     * machine does not know. Nothing at all resolves to the invariant
     * locale's empty name.
     *
     * @param {string} name
     */
    const resolvedName = name=>{
        const exact = localeByName(name);
        const record = exact ?? localeByName(name.split(/[-_]/)[0]);
        if (!record)
        {
            return '';
        }
        return record.neutral ? localeByLcid(record.specific)?.name ?? record.name : record.name;
    };

    /**
     * EnumSystemLocalesEx's walk: each locale's name, its LOCALE_WINDOWS
     * kind and the caller's lParam, until the callback answers FALSE. The
     * names come in their alphabetical order, a language before its
     * regions ("zh", "zh-CN", "zh-Hans", ...): a caller that takes the first
     * locale of a language - the C runtime's setlocale("chinese") - finds the
     * neutral one Windows hands it.
     *
     * @param {number} proc @param {number} flags @param {number} parameter
     */
    const enumerateLocaleNames = (proc, flags, parameter)=>{
        if (!host.call || !host.allocate || wholeAddress(proc) === 0)
        {
            return refuse(ERROR_INVALID_PARAMETER);
        }
        const LOCALE_WINDOWS = 0x01;
        const LOCALE_NEUTRALDATA = 0x10;
        const LOCALE_SPECIFICDATA = 0x20;
        const wanted = flags & (LOCALE_WINDOWS | LOCALE_NEUTRALDATA | LOCALE_SPECIFICDATA);
        const listed = BY_NAME_ORDER.filter(locale=>wanted === 0 || (wanted & LOCALE_WINDOWS) !== 0
            || (wanted & (locale.neutral ? LOCALE_NEUTRALDATA : LOCALE_SPECIFICDATA)) !== 0);
        const call = host.call;
        const thread = host.callerThread?.();
        const block = host.allocate((LOCALE_NAME_MAX_LENGTH + 1) * 2);
        if (block === 0)
        {
            return 0;
        }
        const run = async()=>{
            for (const locale of listed)
            {
                guest.setText(block, locale.name, true);
                const kind = LOCALE_WINDOWS
                    | (locale.neutral ? LOCALE_NEUTRALDATA : LOCALE_SPECIFICDATA);
                if (((await call(wholeAddress(proc), [block, kind, parameter], thread)) | 0) === 0)
                {
                    break;
                }
            }
            host.free?.(block);
            return 1;
        };
        return run();
    };

    // GetStringTypeExA is GetStringTypeA with the locale made explicit in the
    // name: same five arguments, same answer.
    return {
        ...table,

        /** LCIDToLocaleName's answer for the user's locale. */
        GetUserDefaultLocaleName: {
            sig: 'int GetUserDefaultLocaleName(LPWSTR lpLocaleName, int cchLocaleName)',
            /** @param {number[]} args */
            handler: ([buffer, room])=>
                table.LCIDToLocaleName.handler([LCID_EN_US, buffer, room, 0]),
        },

        /** The same machine. */
        GetSystemDefaultLocaleName: {
            sig: 'int GetSystemDefaultLocaleName(LPWSTR, int)',
            /** @param {number[]} args */
            handler: ([buffer, room])=>
                table.LCIDToLocaleName.handler([LCID_EN_US, buffer, room, 0]),
        },

        /**
         * A neutral name answers as itself, not as its language's default
         * locale the LCID calls stand it for: "en" is named "en", its parent
         * the invariant locale. Answered as en-US, its parent was "en" again,
         * and .NET's resources fell back from "en" to "en" for ever.
         */
        GetLocaleInfoEx: {
            sig: 'int GetLocaleInfoEx(LPCWSTR lpLocaleName, LCTYPE, LPWSTR lpLCData, int cchData)',
            /** @param {number[]} args */
            handler: ([name, type, buffer, count])=>{
                const record = localeOfName(wholeAddress(name));
                return record === null ? refuse(ERROR_INVALID_PARAMETER)
                    : answerInfo(record, type >>> 0, wholeAddress(buffer), count | 0, true);
            },
        },

        /** The W forms for the locale the name names. */
        GetDateFormatEx: {
            sig: 'int GetDateFormatEx(LPCWSTR lpLocaleName, DWORD dwFlags, const SYSTEMTIME *, '
                + 'LPCWSTR lpFormat, LPWSTR lpDateStr, int cchDate, LPCWSTR lpCalendar)',
            /** @param {number[]} args */
            handler: ([name, ...rest])=>byName(name, lcid=>
                table.GetDateFormatW.handler([lcid, ...rest.slice(0, 5)])),
        },
        GetTimeFormatEx: {
            sig: 'int GetTimeFormatEx(LPCWSTR, DWORD, const SYSTEMTIME *, LPCWSTR, LPWSTR, '
                + 'int)',
            /** @param {number[]} args */
            handler: ([name, ...rest])=>byName(name, lcid=>
                table.GetTimeFormatW.handler([lcid, ...rest])),
        },

        /**
         * GetNumberFormatEx and GetCurrencyFormatEx, the same
         * with a CURRENCYFMTW.
         */
        GetNumberFormatEx: {
            sig: 'int GetNumberFormatEx(LPCWSTR lpLocaleName, DWORD, LPCWSTR lpValue, '
                + 'const NUMBERFMTW *, LPWSTR, int)',
            /** @param {number[]} args */
            handler: ([name, ...rest])=>byName(name, lcid=>
                table.GetNumberFormatW.handler([lcid, ...rest])),
        },
        GetCurrencyFormatEx: {
            sig: 'int GetCurrencyFormatEx(LPCWSTR lpLocaleName, DWORD dwFlags, LPCWSTR lpValue, '
                + 'const CURRENCYFMTW *lpFormat, LPWSTR lpCurrencyStr, int cchCurrency)',
            /** @param {number[]} args */
            handler: ([name, ...rest])=>byName(name, lcid=>
                table.GetCurrencyFormatW.handler([lcid, ...rest])),
        },

        /**
         * The best specific locale's name with its terminator, or the room it
         * needs with no buffer; LOCALE_NAME_SYSTEM_DEFAULT is the system's.
         * Too little room is ERROR_INSUFFICIENT_BUFFER, as much of the name
         * as fits written, terminated.
         */
        ResolveLocaleName: {
            sig: 'int ResolveLocaleName(LPCWSTR lpNameToResolve, LPWSTR lpLocaleName, '
                + 'int cchLocaleName)',
            /** @param {number[]} args */
            handler: ([name, buffer, room])=>{
                const asked = wholeAddress(name) === 0 ? null : readWideSpan(wholeAddress(name),
                    -1);
                const resolved = asked === null
                    || asked.toLowerCase() === '!x-sys-default-locale'
                    ? MACHINE_LOCALE.name : resolvedName(asked);
                if (wholeAddress(buffer) === 0)
                {
                    return resolved.length + 1;
                }
                if ((room | 0) < resolved.length + 1)
                {
                    if ((room | 0) > 0)
                    {
                        guest.setText(wholeAddress(buffer), resolved, true, room | 0);
                    }
                    return refuse(ERROR_INSUFFICIENT_BUFFER);
                }
                guest.setText(wholeAddress(buffer), resolved, true);
                return resolved.length + 1;
            },
        },

        /**
         * Every locale this machine has, neutral and specific, by name: the
         * callback is handed the name, LOCALE_WINDOWS with LOCALE_NEUTRALDATA
         * or LOCALE_SPECIFICDATA, and the lParam. LOCALE_NEUTRALDATA or
         * LOCALE_SPECIFICDATA alone asks for that kind; there are no
         * supplemental locales and no alternate sorts by name.
         */
        EnumSystemLocalesEx: {
            sig: 'BOOL EnumSystemLocalesEx(LOCALE_ENUMPROCEX lpLocaleEnumProcEx, DWORD dwFlags, '
                + 'LPARAM lParam, LPVOID lpReserved)',
            /** @param {number[]} args */
            handler: args=>enumerateLocaleNames(args[0], args[1] >>> 0,
                /** @type {number} */ (forwarded(args, 2, true))),
        },
        GetStringTypeExA: table.GetStringTypeA,

        /**
         * The Ex form keeps the locale in the W form too, so it has the A
         * form's five arguments; a wide character's type does not depend on
         * it, and the rest is GetStringTypeW.
         */
        GetStringTypeExW: {
            sig: 'BOOL GetStringTypeExW(LCID Locale, DWORD dwInfoType, LPCWSTR lpSrcStr, '
                + 'int cchSrc, LPWORD lpCharType)',
            /** @param {number[]} args */
            handler: ([, ...rest])=>table.GetStringTypeW.handler(rest),
        },
    };
}
