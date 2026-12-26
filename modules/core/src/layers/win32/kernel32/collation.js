/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How CompareString orders text and LCMapString's LCMAP_SORTKEY writes it:
 * Windows' word sort, by its levels.
 *
 * A character weighs in at three levels, compared one after the other over
 * the whole string: what it is (its primary weight), its diacritics, its
 * case, width and kana. The primary weights run in Windows' order -- the
 * punctuation in code order, then the mathematical signs, then the digits by
 * value, then the letters, script by script, each with its accented and
 * compatibility forms; an accent is a diacritic weight and a capital a case
 * weight on its base letter, so "a" < "A" < "b" and "á" falls between "a"
 * and "b". NUL, and the characters Unicode gives no weight, count for
 * nothing. A word sort leaves the hyphen and the apostrophe out of the three
 * levels and compares them only when everything else is equal (SORT_STRINGSORT
 * makes them punctuation, first among it); NORM_IGNORESYMBOLS leaves all
 * punctuation and signs out, NORM_IGNORENONSPACE the diacritics,
 * NORM_IGNORECASE the case, NORM_IGNOREWIDTH and NORM_IGNOREKANATYPE those
 * parts of the third level.
 *
 * A sort key is the levels' weights in order, each level closed by a 0x01
 * byte and the key by a 0x00: every weight byte is 2 or more, so comparing
 * two keys byte by byte orders them as CompareString does.
 */

export const NORM_IGNORECASE = 0x00000001;
export const NORM_IGNORENONSPACE = 0x00000002;
export const NORM_IGNORESYMBOLS = 0x00000004;
const LINGUISTIC_IGNORECASE = 0x00000010;
const LINGUISTIC_IGNOREDIACRITIC = 0x00000020;
export const SORT_STRINGSORT = 0x00001000;
export const SORT_DIGITSASNUMBERS = 0x00000008;
const NORM_IGNOREKANATYPE = 0x00010000;
const NORM_IGNOREWIDTH = 0x00020000;

/** The primary weights' bands. */
const CONTROL = 1 << 16;
const PUNCTUATION = 2 << 16;
const SIGN = 3 << 16;
const DIGIT = 4 << 16;
const LETTER = 5 << 16;

/** ASCII's punctuation, in Windows' order; a word sort leaves out the first two. */
const ASCII_PUNCTUATION = '\'-\t\n\v\f\r !"#$%&()*,./:;?@[\\]^_`{|}~';
/** The signs after the punctuation. */
const ASCII_SIGNS = '+<=>';

/**
 * Case, width and kana: the third level's parts, in Windows' order -- a
 * small letter before a capital, a halfwidth form before the plain one
 * before a wide or compatibility one, katakana before hiragana.
 */
const UPPER = 0x40;
const HIRAGANA = 0x20;
const WIDE = 0x08;
const PLAIN = 0x04;

/** The letters a base letter stands for where Unicode gives it no decomposition. */
const EXPANSIONS = new Map([
    ['æ', 'ae'], ['Æ', 'AE'], ['\u0153', 'oe'], ['\u0152', 'OE'], ['ß', 'ss'],
    ['\u0133', 'ij'], ['\u0132', 'IJ'],
]);

/** Letters that are a base letter with a mark Unicode does not decompose. */
/** @type {ReadonlyMap<string, [string, number]>} */
const STROKED = new Map([
    ['ø', ['o', 0x0338]], ['Ø', ['O', 0x0338]], ['\u0111', ['d', 0x0335]],
    ['\u0110', ['D', 0x0335]], ['\u0142', ['l', 0x0337]], ['\u0141', ['L', 0x0337]],
    ['\u0127', ['h', 0x0335]], ['\u0126', ['H', 0x0335]], ['\u0167', ['t', 0x0335]],
    ['\u0166', ['T', 0x0335]], ['\u0131', ['i', 0x02ff]],
]);

/**
 * @typedef {Object} Weights
 * @property {number[]} primary
 * @property {number[]} diacritic  One a primary weight.
 * @property {number[]} tertiary   One a primary weight.
 * @property {number[]} special    A word sort's hyphens and apostrophes: where, and which.
 */

/** @param {string} character */
const isLetter = character=>/\p{L}/u.test(character);
/** @param {string} character */
const isMark = character=>/\p{M}/u.test(character);
/** @param {string} character */
const isIgnorable = character=>/[\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u.test(character)
    && !/[\u200e\u200f]/.test(character);

/**
 * A script's band, from its letters' code points: Latin first, then Greek,
 * Cyrillic and the rest in Unicode's order.
 *
 * @param {number} code
 */
const scriptRank = code=>{
    if (code < 0x0370 || (code >= 0x1e00 && code < 0x1f00) || (code >= 0xff21 && code <= 0xff5a))
    {
        return 0;
    }
    if (code < 0x0400 || (code >= 0x1f00 && code < 0x2000))
    {
        return 1;
    }
    return 2 + (code >> 8);
};

/** @param {number} code */
const isHiragana = code=>(code >= 0x3041 && code <= 0x3096) || code === 0x309d || code === 0x309e;

/**
 * The width part of a compatibility form's third level: a halfwidth form
 * below the plain character, any other form above it.
 *
 * @param {string} character
 */
const widthOf = character=>{
    const code = /** @type {number} */ (character.codePointAt(0));
    return code >= 0xff61 && code <= 0xffdc ? 0 : WIDE;
};

/** @param {number} code */
const toHiragana = code=>((code >= 0x30a1 && code <= 0x30f6) || code === 0x30fd || code === 0x30fe
    ? code - 0x60 : code);

/**
 * A string's weights.
 *
 * @param {string} text @param {number} flags
 * @returns {Weights}
 */
function weigh(text, flags){
    const stringSort = (flags & SORT_STRINGSORT) !== 0;
    const ignoreSymbols = (flags & NORM_IGNORESYMBOLS) !== 0;
    const ignoreMarks = (flags & (NORM_IGNORENONSPACE | LINGUISTIC_IGNOREDIACRITIC)) !== 0;
    const ignoreCase = (flags & (NORM_IGNORECASE | LINGUISTIC_IGNORECASE)) !== 0;
    /** @type {Weights} */
    const weights = { primary: [], diacritic: [], tertiary: [], special: [] };
    /** @param {number} primary @param {number} diacritic @param {number} tertiary */
    const push = (primary, diacritic, tertiary)=>{
        weights.primary.push(primary);
        weights.diacritic.push(ignoreMarks ? 2 : diacritic);
        let third = tertiary;
        if (ignoreCase)
        {
            third &= ~UPPER;
        }
        if ((flags & NORM_IGNOREWIDTH) !== 0)
        {
            third = third & ~(WIDE | PLAIN) | PLAIN;
        }
        if ((flags & NORM_IGNOREKANATYPE) !== 0)
        {
            third &= ~HIRAGANA;
        }
        weights.tertiary.push(2 + third);
    };
    /** A combining mark after its letter: a diacritic weight added to the letter's. */
    const addMark = (/** @type {number} */ mark)=>{
        const last = weights.diacritic.length - 1;
        if (last >= 0 && !ignoreMarks)
        {
            weights.diacritic[last] = Math.min(255, weights.diacritic[last] + markWeight(mark));
        }
    };

    const characters = [...text];
    for (let index = 0; index < characters.length; index++)
    {
        const character = characters[index];
        const code = /** @type {number} */ (character.codePointAt(0));
        if (code === 0 || isIgnorable(character))
        {
            continue;
        }
        const ascii = code < 0x80 ? ASCII_PUNCTUATION.indexOf(character) : -1;
        if (ascii !== -1 && ascii < 2 && !stringSort)
        {
            if (!ignoreSymbols)
            {
                weights.special.push(weights.primary.length, ascii + 2);
            }
            continue;
        }
        if (ascii !== -1)
        {
            if (!ignoreSymbols)
            {
                push(PUNCTUATION + ascii, 2, PLAIN);
            }
            continue;
        }
        const sign = code < 0x80 ? ASCII_SIGNS.indexOf(character) : -1;
        if (sign !== -1)
        {
            if (!ignoreSymbols)
            {
                push(SIGN + sign, 2, PLAIN);
            }
            continue;
        }
        if (code < 0x20 || (code >= 0x7f && code < 0xa0))
        {
            push(CONTROL + code, 2, PLAIN);
            continue;
        }
        if (isMark(character))
        {
            addMark(code);
            continue;
        }
        const digit = digitValue(character);
        if (digit !== null && (flags & SORT_DIGITSASNUMBERS) !== 0)
        {
            // A run of digits is one number: its length without leading
            // zeros first, so a longer number is the larger, then its digits.
            const run = [digit];
            while (index + 1 < characters.length && digitValue(characters[index + 1]) !== null)
            {
                run.push(/** @type {number} */ (digitValue(characters[++index])));
            }
            const significant = run.slice(Math.max(0, run.findIndex(value=>value !== 0)));
            push(DIGIT + 0x100 + (run.every(value=>value === 0) ? 0 : significant.length), 2,
                PLAIN);
            for (const value of run.every(each=>each === 0) ? [0] : significant)
            {
                push(DIGIT + value, 2, PLAIN);
            }
            continue;
        }
        if (digit !== null)
        {
            push(DIGIT + digit, 2, character === String(digit) ? PLAIN : widthOf(character));
            continue;
        }
        if (!isLetter(character))
        {
            if (!ignoreSymbols)
            {
                push((/\p{S}/u.test(character) ? SIGN : PUNCTUATION) + 0x100 + code, 2, PLAIN);
            }
            continue;
        }
        letter(character, code, push, addMark);
    }
    return weights;
}

/**
 * A letter's weights: its base letter's primary weight, its marks as
 * diacritics, its case, width and kana as the third level.
 *
 * @param {string} character @param {number} code
 * @param {(primary: number, diacritic: number, tertiary: number) => void} push
 * @param {(mark: number) => void} addMark
 */
function letter(character, code, push, addMark){
    const expanded = EXPANSIONS.get(character);
    if (expanded !== undefined)
    {
        for (const part of expanded)
        {
            letter(part, /** @type {number} */ (part.codePointAt(0)), push, addMark);
        }
        return;
    }
    const stroked = STROKED.get(character);
    let width = PLAIN;
    let base;
    /** @type {number[]} */
    let marks;
    if (stroked !== undefined)
    {
        base = stroked[0];
        marks = [stroked[1]];
    }
    else
    {
        let decomposed = character.normalize('NFD');
        if ([...decomposed].length === 1 && decomposed === character)
        {
            const compatible = character.normalize('NFKD');
            if (compatible !== character && [...compatible].length >= 1)
            {
                width = widthOf(character);
                decomposed = compatible;
            }
        }
        const parts = [...decomposed];
        base = parts[0];
        marks = parts.slice(1).filter(isMark).map(mark=>/** @type {number} */ (mark.codePointAt(0)));
    }
    const baseCode = /** @type {number} */ (base.codePointAt(0));
    const kana = toHiragana(baseCode);
    const lower = String.fromCodePoint(kana).toLowerCase();
    const lowerCode = /** @type {number} */ (lower.codePointAt(0));
    const upper = base !== base.toLowerCase() ? UPPER : 0;
    push(LETTER + scriptRank(lowerCode) * 0x10000 + lowerCode, 2,
        upper | width | (kana === baseCode && isHiragana(baseCode) ? HIRAGANA : 0));
    for (const mark of marks)
    {
        addMark(mark);
    }
    void code;
}

/** The commonest marks, in the order Windows weighs them; the rest follow by code. */
const MARK_ORDER = [0x0301, 0x0300, 0x0303, 0x0309, 0x0308, 0x0306, 0x0302, 0x030c, 0x030a,
    0x0304, 0x0307, 0x0328, 0x0327, 0x030b];

/** A combining mark's diacritic weight: its place among the marks. @param {number} mark */
const markWeight = mark=>{
    if (mark === 0x02ff)
    {
        // The dotless i: a mark below every other, its own capital's dot among them.
        return 1;
    }
    const ranked = MARK_ORDER.indexOf(mark);
    if (ranked !== -1)
    {
        return ranked + 2;
    }
    return mark >= 0x0300 && mark < 0x0370 ? mark - 0x0300 + 16
        : 128 + (mark & 0x7f);
};

/**
 * A digit's value, for the characters Unicode counts as decimal digits and
 * the superscripts among Latin-1's.
 *
 * @param {string} character
 * @returns {number | null}
 */
function digitValue(character){
    if (!/[\p{Nd}\u00b2\u00b3\u00b9]/u.test(character))
    {
        return null;
    }
    const plain = character.normalize('NFKD');
    if (/^[0-9]$/.test(plain))
    {
        return Number(plain);
    }
    let start = /** @type {number} */ (character.codePointAt(0));
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1)))
    {
        start--;
    }
    return (/** @type {number} */ (character.codePointAt(0)) - start) % 10;
}

/**
 * Whether NORM_IGNORESYMBOLS leaves a character out: punctuation, signs and
 * spaces, the hyphen and the apostrophe among them.
 *
 * @param {string} character
 */
export function isSymbol(character){
    const code = /** @type {number} */ (character.codePointAt(0));
    if (code < 0x80)
    {
        return ASCII_PUNCTUATION.includes(character) || ASCII_SIGNS.includes(character);
    }
    return /[\p{P}\p{S}\p{Z}]/u.test(character);
}

/** @param {number[]} left @param {number[]} right */
const compareLists = (left, right)=>{
    const length = Math.min(left.length, right.length);
    for (let at = 0; at < length; at++)
    {
        if (left[at] !== right[at])
        {
            return left[at] < right[at] ? -1 : 1;
        }
    }
    return Math.sign(left.length - right.length);
};

/**
 * Two strings' order, -1, 0 or 1: the levels one after the other, the
 * hyphens and apostrophes of a word sort last.
 *
 * @param {string} left @param {string} right @param {number} flags
 */
export function compareText(left, right, flags){
    const a = weigh(left, flags);
    const b = weigh(right, flags);
    return compareLists(a.primary, b.primary) || compareLists(a.diacritic, b.diacritic)
        || compareLists(a.tertiary, b.tertiary) || compareLists(a.special, b.special);
}

/** The flags an ASCII character's weights depend on: it has no mark, width or kana. */
const ASCII_FLAGS = NORM_IGNORECASE | NORM_IGNORESYMBOLS | LINGUISTIC_IGNORECASE | SORT_STRINGSORT;

/**
 * ASCII's weights under some flags, as `weigh` gives them to each character alone: its primary
 * weight and its third, 0 for one that counts for nothing, and which special one it is.
 *
 * @typedef {{ primary: Int32Array, tertiary: Uint8Array, special: Uint8Array }} AsciiWeights
 * @type {Map<number, AsciiWeights>}
 */
const asciiWeights = new Map();
/** @param {number} flags */
const weightsOfAscii = flags=>{
    let weights = asciiWeights.get(flags & ASCII_FLAGS);
    if (weights === undefined)
    {
        weights = { primary: new Int32Array(128), tertiary: new Uint8Array(128),
            special: new Uint8Array(128) };
        for (let code = 0; code < 128; code++)
        {
            const one = weigh(String.fromCharCode(code), flags & ASCII_FLAGS);
            weights.primary[code] = one.primary[0] ?? 0;
            weights.tertiary[code] = one.tertiary[0] ?? 0;
            weights.special[code] = one.special[1] ?? 0;
        }
        asciiWeights.set(flags & ASCII_FLAGS, weights);
    }
    return weights;
};

/** @typedef {{ u8: (address: number) => number, u16: (address: number) => number }} Units */

/**
 * How many ASCII characters a text is, or -1 where another is among them.
 *
 * @param {Units} guest @param {number} at @param {number} length  -1: up to its terminator
 * @param {1 | 2} unit
 */
const asciiLength = (guest, at, length, unit)=>{
    for (let index = 0; index !== length; index++)
    {
        const code = unit === 1 ? guest.u8(at + index) : guest.u16(at + index * 2);
        if (code === 0 && length === -1)
        {
            return index;
        }
        if (code >= 128)
        {
            return -1;
        }
    }
    return length;
};

/**
 * `compareText` of two ASCII texts read where they lie, no string or list made: the names and
 * keys a program compares by the thousand. Null where a character is not ASCII, or the flags
 * weigh more than one character at a time.
 *
 * @param {Units} guest @param {number} left @param {number} leftLength  -1: up to its terminator
 * @param {number} right @param {number} rightLength @param {1 | 2} unit @param {number} flags
 * @returns {number | null}
 */
export function compareAscii(guest, left, leftLength, right, rightLength, unit, flags){
    const lefts = (flags & SORT_DIGITSASNUMBERS) !== 0 ? -1
        : asciiLength(guest, left, leftLength, unit);
    const rights = lefts < 0 ? -1 : asciiLength(guest, right, rightLength, unit);
    if (rights < 0)
    {
        return null;
    }
    const { primary, tertiary, special } = weightsOfAscii(flags);
    let third = 0;
    let specials = 0;
    let a = 0;
    let b = 0;
    for (;;)
    {
        let one = 0;
        let other = 0;
        while (a < lefts && primary[one = unitAt(guest, left, a, unit)] === 0)
        {
            specials |= special[one];
            a++;
        }
        while (b < rights && primary[other = unitAt(guest, right, b, unit)] === 0)
        {
            specials |= special[other];
            b++;
        }
        if (a === lefts || b === rights)
        {
            break;
        }
        if (primary[one] !== primary[other])
        {
            return primary[one] < primary[other] ? -1 : 1;
        }
        third ||= Math.sign(tertiary[one] - tertiary[other]);
        a++;
        b++;
    }
    return a < lefts ? 1 : b < rights ? -1 : third
        || (specials === 0 ? 0 : compareSpecials(guest, left, lefts, right, rights, unit, flags));
}

/** @param {Units} guest @param {number} at @param {number} index @param {1 | 2} unit */
const unitAt = (guest, at, index, unit)=>(unit === 1 ? guest.u8(at + index)
    : guest.u16(at + index * 2));

/**
 * The last level of two ASCII texts equal in the others: where each hyphen and apostrophe
 * stands among the characters that weigh, then which it is.
 *
 * @param {Units} guest @param {number} left @param {number} lefts
 * @param {number} right @param {number} rights @param {1 | 2} unit @param {number} flags
 */
const compareSpecials = (guest, left, lefts, right, rights, unit, flags)=>{
    const { primary, special } = weightsOfAscii(flags);
    let a = 0;
    let b = 0;
    let before = 0;
    let beforeOther = 0;
    for (;;)
    {
        let one = 0;
        let other = 0;
        while (a < lefts && special[one = unitAt(guest, left, a, unit)] === 0)
        {
            before += primary[one] === 0 ? 0 : 1;
            a++;
        }
        while (b < rights && special[other = unitAt(guest, right, b, unit)] === 0)
        {
            beforeOther += primary[other] === 0 ? 0 : 1;
            b++;
        }
        if (a === lefts || b === rights)
        {
            return (a < lefts ? 1 : 0) - (b < rights ? 1 : 0);
        }
        const order = before - beforeOther || special[one] - special[other];
        if (order !== 0)
        {
            return Math.sign(order);
        }
        a++;
        b++;
    }
};

/**
 * A string's sort key.
 *
 * @param {string} text @param {number} flags
 * @returns {Uint8Array}
 */
export function sortKey(text, flags){
    const { primary, diacritic, tertiary, special } = weigh(text, flags);
    /** @type {number[]} */
    const out = [];
    for (const weight of primary)
    {
        // Seven bits a byte, each lifted past the separators.
        out.push(2 + (weight >> 14 & 0x7f), 2 + (weight >> 7 & 0x7f), 2 + (weight & 0x7f));
    }
    out.push(1);
    out.push(...trimmed(diacritic), 1);
    out.push(...trimmed(tertiary), 1);
    for (let at = 0; at < special.length; at += 2)
    {
        out.push(2 + (special[at] >> 7 & 0x7f), 2 + (special[at] & 0x7f), special[at + 1]);
    }
    out.push(0);
    return Uint8Array.from(out);
}

/** A level's weights without the plain ones at its end, which sort as none. @param {number[]} level */
const trimmed = level=>{
    let end = level.length;
    while (end > 0 && level[end - 1] === 2)
    {
        end--;
    }
    return level.slice(0, end);
};
