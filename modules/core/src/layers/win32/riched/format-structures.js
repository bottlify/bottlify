/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * CHARFORMAT and PARAFORMAT, and their second forms: read and written by their size, and laid
 * over a format by their mask. A format is a plain object under the header's own field names,
 * never changed once made.
 */

import { read, struct, write } from '../../../system/layout.js';

const LF_FACESIZE = 32;
const MAX_TAB_STOPS = 32;

/** richedit.h's CFM_ masks; an effect's bit in dwEffects is its mask's. */
export const CFM = Object.freeze({ BOLD: 0x1, ITALIC: 0x2, UNDERLINE: 0x4, STRIKEOUT: 0x8,
    PROTECTED: 0x10, LINK: 0x20, SMALLCAPS: 0x40, ALLCAPS: 0x80, HIDDEN: 0x100, OUTLINE: 0x200,
    SHADOW: 0x400, EMBOSS: 0x800, IMPRINT: 0x1000, DISABLED: 0x2000, REVISED: 0x4000,
    REVAUTHOR: 0x8000, SCRIPT: 0x30000, ANIMATION: 0x40000, STYLE: 0x80000, KERNING: 0x100000,
    SPACING: 0x200000, WEIGHT: 0x400000, UNDERLINETYPE: 0x800000, LCID: 0x2000000,
    BACKCOLOR: 0x4000000, CHARSET: 0x8000000, OFFSET: 0x10000000, FACE: 0x20000000,
    SIZE: 0x80000000, COLOR: 0x40000000 });
/** A weight above this is bold where nothing says whether it is. */
const BOLD_ABOVE = 550;
const [FW_NORMAL, FW_BOLD] = [400, 700];

/** richedit.h's PFM_ masks; an effect's bit in wEffects is its mask's, sixteen lower. */
export const PFM = Object.freeze({ STARTINDENT: 0x1, RIGHTINDENT: 0x2, OFFSET: 0x4,
    ALIGNMENT: 0x8, TABSTOPS: 0x10, NUMBERING: 0x20, SPACEBEFORE: 0x40, SPACEAFTER: 0x80,
    LINESPACING: 0x100, STYLE: 0x400, BORDER: 0x800, SHADING: 0x1000, NUMBERINGSTYLE: 0x2000,
    NUMBERINGTAB: 0x4000, NUMBERINGSTART: 0x8000, RTLPARA: 0x10000, OFFSETINDENT: 0x80000000 });
const PFM_EFFECTS = 0x50ff0000;

const charFormat = struct([['cbSize', 'u32'], ['dwMask', 'u32'], ['dwEffects', 'u32'],
    ['yHeight', 'i32'], ['yOffset', 'i32'], ['crTextColor', 'u32'], ['bCharSet', 'u8'],
    ['bPitchAndFamily', 'u8'], ['szFaceName', 'tchar', LF_FACESIZE]]);
const charFormat2 = struct([[null, charFormat], ['wWeight', 'u16'], ['sSpacing', 'i16'],
    ['crBackColor', 'u32'], ['lcid', 'u32'], ['dwReserved', 'u32'], ['sStyle', 'i16'],
    ['wKerning', 'u16'], ['bUnderlineType', 'u8'], ['bAnimation', 'u8'], ['bRevAuthor', 'u8'],
    [null, 'u8']]);
const paraFormat = struct([['cbSize', 'u32'], ['dwMask', 'u32'], ['wNumbering', 'u16'],
    ['wEffects', 'u16'], ['dxStartIndent', 'i32'], ['dxRightIndent', 'i32'], ['dxOffset', 'i32'],
    ['wAlignment', 'u16'], ['cTabCount', 'i16'], ['rgxTabs', 'i32', MAX_TAB_STOPS]]);
const paraFormat2 = struct([[null, paraFormat], ['dySpaceBefore', 'i32'], ['dySpaceAfter', 'i32'],
    ['dyLineSpacing', 'i32'], ['sStyle', 'i16'], ['bLineSpacingRule', 'u8'],
    ['bOutlineLevel', 'u8'], ['wShadingWeight', 'u16'], ['wShadingStyle', 'u16'],
    ['wNumberingStart', 'u16'], ['wNumberingStyle', 'u16'], ['wNumberingTab', 'u16'],
    ['wBorderSpace', 'u16'], ['wBorderWidth', 'u16'], ['wBorders', 'u16']]);

/**
 * @typedef {Readonly<Record<string, any>>} Format  its effects under `effects`
 * @typedef {Object} Family  A structure of formatting, in its forms.
 * @property {string} effects  the field its effects are in
 * @property {(mask: number) => number} effectsOf  the effects a mask names
 * @property {readonly (readonly [number, readonly string[]])[]} fields  by the mask's bit
 * @property {ReadonlyMap<number, { table: any, mask: number, wide: boolean }>} forms
 *     by cbSize: the layout and every bit the form can say
 */

/** @param {readonly (readonly [number, unknown])[]} fields */
const bitsOf = fields=>fields.reduce((all, [bit])=>(all | bit) >>> 0, 0);

const EFFECTS = CFM.BOLD | CFM.ITALIC | CFM.UNDERLINE | CFM.STRIKEOUT | CFM.PROTECTED | CFM.LINK
    | CFM.COLOR;
const EFFECTS2 = EFFECTS | CFM.SMALLCAPS | CFM.ALLCAPS | CFM.HIDDEN | CFM.OUTLINE | CFM.SHADOW
    | CFM.EMBOSS | CFM.IMPRINT | CFM.DISABLED | CFM.REVISED | CFM.SCRIPT | CFM.BACKCOLOR;
/** @type {Family['fields']} */
const CHAR_FIELDS = [[CFM.SIZE, ['yHeight']], [CFM.OFFSET, ['yOffset']],
    [CFM.COLOR, ['crTextColor']], [CFM.CHARSET, ['bCharSet']],
    [CFM.FACE, ['szFaceName', 'bPitchAndFamily']]];
/** @type {Family['fields']} */
const CHAR_FIELDS2 = [[CFM.WEIGHT, ['wWeight']], [CFM.SPACING, ['sSpacing']],
    [CFM.BACKCOLOR, ['crBackColor']], [CFM.LCID, ['lcid']], [CFM.STYLE, ['sStyle']],
    [CFM.KERNING, ['wKerning']], [CFM.UNDERLINETYPE, ['bUnderlineType']],
    [CFM.ANIMATION, ['bAnimation']], [CFM.REVAUTHOR, ['bRevAuthor']]];
const CFM_ALL = (EFFECTS | bitsOf(CHAR_FIELDS)) >>> 0;
const CFM_ALL2 = (EFFECTS2 | CFM_ALL | bitsOf(CHAR_FIELDS2)) >>> 0;

/** CHARFORMAT and CHARFORMAT2, each in ANSI and UTF-16: the size tells the four apart. */
/** @type {Family} */
export const CHAR_FORMAT = {
    effects: 'dwEffects',
    effectsOf: mask=>(mask & EFFECTS2) >>> 0,
    fields: [...CHAR_FIELDS, ...CHAR_FIELDS2],
    forms: new Map([1, 2].flatMap(unit=>[[charFormat, CFM_ALL], [charFormat2, CFM_ALL2]]
        .map(([layout, mask])=>{
            const table = /** @type {typeof charFormat} */ (layout).at(4, unit);
            return [table.SIZE, { table, mask: /** @type {number} */ (mask), wide: unit === 2 }];
        }))),
};

/** @type {Family['fields']} */
const PARA_FIELDS = [[PFM.STARTINDENT, ['dxStartIndent']], [PFM.RIGHTINDENT, ['dxRightIndent']],
    [PFM.OFFSET, ['dxOffset']], [PFM.ALIGNMENT, ['wAlignment']],
    [PFM.TABSTOPS, ['cTabCount', 'rgxTabs']], [PFM.NUMBERING, ['wNumbering']]];
/** @type {Family['fields']} */
const PARA_FIELDS2 = [[PFM.SPACEBEFORE, ['dySpaceBefore']], [PFM.SPACEAFTER, ['dySpaceAfter']],
    [PFM.LINESPACING, ['dyLineSpacing', 'bLineSpacingRule']], [PFM.STYLE, ['sStyle']],
    [PFM.BORDER, ['wBorderSpace', 'wBorderWidth', 'wBorders']],
    [PFM.SHADING, ['wShadingWeight', 'wShadingStyle']],
    [PFM.NUMBERINGSTYLE, ['wNumberingStyle']], [PFM.NUMBERINGTAB, ['wNumberingTab']],
    [PFM.NUMBERINGSTART, ['wNumberingStart']]];
const PFM_ALL = (bitsOf(PARA_FIELDS) | PFM.OFFSETINDENT | PFM.RTLPARA) >>> 0;

/** PARAFORMAT and PARAFORMAT2. @type {Family} */
export const PARA_FORMAT = {
    effects: 'wEffects',
    effectsOf: mask=>(mask & PFM_EFFECTS) >>> 16,
    fields: [...PARA_FIELDS, ...PARA_FIELDS2],
    forms: new Map([[paraFormat, PFM_ALL],
        [paraFormat2, (PFM_ALL | PFM_EFFECTS | bitsOf(PARA_FIELDS2)) >>> 0]]
        .map(([layout, mask])=>{
            const table = /** @type {typeof paraFormat} */ (layout).at(4);
            return [table.SIZE, { table, mask: /** @type {number} */ (mask), wide: false }];
        })),
};

/**
 * The structure at an address: what it says and which of it; null for a size that is none of
 * its forms.
 *
 * @param {import('../common/guest.js').Guest} guest @param {Family} family
 * @param {number} address
 * @returns {{ mask: number, said: Format } | null}
 */
export function readFormat(guest, family, address){
    const form = address === 0 ? undefined : family.forms.get(guest.u32(address));
    if (!form)
    {
        return null;
    }
    const { table, wide } = form;
    const mask = (guest.u32(address + table.dwMask) & form.mask) >>> 0;
    /** @type {Record<string, any>} */
    const said = { [family.effects]: Number(read(guest, address, table, family.effects)) };
    for (const [bit, names] of family.fields)
    {
        for (const name of (mask & bit) !== 0 ? names : [])
        {
            said[name] = name === 'szFaceName'
                ? guest.text(address + table.szFaceName, wide,
                    wide ? LF_FACESIZE * 2 : LF_FACESIZE)
                : name === 'rgxTabs' ? Array.from({ length: said.cTabCount },
                    (_, i)=>guest.i32(address + table.rgxTabs + i * 4))
                    : Number(read(guest, address, table, name));
            if (name === 'cTabCount')
            {
                said.cTabCount = Math.max(0, Math.min(MAX_TAB_STOPS, said.cTabCount));
            }
        }
    }
    // A relative indent says its amount where the absolute one would be.
    if ((mask & PFM.OFFSETINDENT) !== 0 && family === PARA_FORMAT)
    {
        said.dxStartIndent = guest.i32(address + table.dxStartIndent);
    }
    return { mask, said };
}

/**
 * Fills the structure at an address with a format, its mask what is said of it; the mask, or 0
 * for a size that is none of its forms, which is left alone.
 *
 * @param {import('../common/guest.js').Guest} guest @param {Family} family
 * @param {number} address @param {Format} format
 * @param {number} mask  what the format is known by
 */
export function writeFormat(guest, family, address, format, mask){
    const form = address === 0 ? undefined : family.forms.get(guest.u32(address));
    if (!form)
    {
        return 0;
    }
    const { table, wide } = form;
    const told = (mask & form.mask) >>> 0;
    guest.set32(address + table.dwMask, told);
    write(guest, address, table, family.effects,
        format[family.effects] & family.effectsOf(form.mask));
    for (const name of family.fields.flatMap(([bit, names])=>((bit & form.mask) !== 0
        ? names : [])))
    {
        if (name === 'szFaceName')
        {
            guest.setText(address + table.szFaceName, format.szFaceName, wide, LF_FACESIZE);
        }
        else if (name === 'rgxTabs')
        {
            for (let i = 0; i < MAX_TAB_STOPS; i++)
            {
                guest.set32(address + table.rgxTabs + i * 4, format.rgxTabs[i] ?? 0);
            }
        }
        else
        {
            write(guest, address, table, name, format[name]);
        }
    }
    return told;
}

/**
 * A format with what a structure says of it laid over.
 *
 * @param {Family} family @param {Format} format
 * @param {{ mask: number, said: Format }} change @returns {Format}
 */
function laidOver(family, format, { mask, said }){
    const effects = family.effectsOf(mask);
    /** @type {Record<string, any>} */
    const made = { ...format, [family.effects]:
        (format[family.effects] & ~effects | said[family.effects] & effects) >>> 0 };
    for (const [bit, names] of family.fields)
    {
        for (const name of (mask & bit) !== 0 ? names : [])
        {
            made[name] = said[name];
        }
    }
    return made;
}

/**
 * A character format changed. The weight and the bold effect follow one another where only one
 * is said, and an underline's kind turns the underline on, or off with none.
 *
 * @param {Format} format @param {{ mask: number, said: Format }} change @returns {Format}
 */
export function changedCharacters(format, change){
    const { mask, said } = change;
    let { dwEffects } = said;
    let bits = mask;
    let { wWeight } = said;
    if ((mask & (CFM.WEIGHT | CFM.BOLD)) === CFM.WEIGHT)
    {
        bits |= CFM.BOLD;
        dwEffects = wWeight > BOLD_ABOVE ? dwEffects | CFM.BOLD : dwEffects & ~CFM.BOLD;
    }
    else if ((mask & (CFM.WEIGHT | CFM.BOLD)) === CFM.BOLD)
    {
        bits |= CFM.WEIGHT;
        wWeight = (dwEffects & CFM.BOLD) !== 0 ? FW_BOLD : FW_NORMAL;
    }
    if ((mask & (CFM.UNDERLINETYPE | CFM.UNDERLINE)) === CFM.UNDERLINETYPE)
    {
        bits |= CFM.UNDERLINE;
        dwEffects = said.bUnderlineType !== 0 ? dwEffects | CFM.UNDERLINE
            : dwEffects & ~CFM.UNDERLINE;
    }
    return laidOver(CHAR_FORMAT, format, { mask: bits >>> 0,
        said: { ...said, dwEffects, wWeight } });
}

/**
 * A paragraph's format changed; PFM_OFFSETINDENT moves the indent there is, where
 * PFM_STARTINDENT does not set it.
 *
 * @param {Format} format @param {{ mask: number, said: Format }} change @returns {Format}
 */
export function changedParagraph(format, change){
    const made = laidOver(PARA_FORMAT, format, change);
    return (change.mask & (PFM.OFFSETINDENT | PFM.STARTINDENT)) >>> 0 === PFM.OFFSETINDENT
        ? { ...made, dxStartIndent: format.dxStartIndent + change.said.dxStartIndent } : made;
}

/**
 * The bits of a mask all of some formats agree on.
 *
 * @param {Family} family @param {readonly Format[]} formats
 */
export function agreed(family, formats){
    const [first, ...others] = formats;
    let mask = 0xffffffff;
    for (const other of others)
    {
        for (const [bit, names] of family.fields)
        {
            if (names.some(name=>`${first[name]}` !== `${other[name]}`))
            {
                mask &= ~bit;
            }
        }
        const differ = first[family.effects] ^ other[family.effects];
        for (let bit = 1; bit !== 0; bit <<= 1)
        {
            if ((family.effectsOf(bit) & differ) !== 0)
            {
                // Subscript and superscript are told of by one mask.
                mask &= ~(family === CHAR_FORMAT && (bit & CFM.SCRIPT) !== 0 ? CFM.SCRIPT : bit);
            }
        }
    }
    return mask >>> 0;
}

const TWIPS_PER_INCH = 1440;
const CFU_UNDERLINE = 1;
/** ES_CENTER and ES_RIGHT, the centre before the right where both are, to PFA_ values. */
const ALIGNMENTS = [1, 3, 2, 3];

/**
 * The character format a font is, in the colours of the window.
 *
 * @param {{ em: number, dpi: number, weight: number, italic: number, underline: number,
 *     strikeOut: number, charSet: number, pitchAndFamily: number, faceName: string }} font
 *     `em`: its character height in pixels
 * @param {number} lcid @returns {Format}
 */
export const formatOfFont = (font, lcid)=>({
    dwEffects: (CFM.COLOR | CFM.BACKCOLOR | (font.weight > BOLD_ABOVE ? CFM.BOLD : 0)
        | (font.italic ? CFM.ITALIC : 0) | (font.underline ? CFM.UNDERLINE : 0)
        | (font.strikeOut ? CFM.STRIKEOUT : 0)) >>> 0,
    yHeight: Math.round(font.em * TWIPS_PER_INCH / font.dpi), yOffset: 0, crTextColor: 0,
    bCharSet: font.charSet, bPitchAndFamily: font.pitchAndFamily, szFaceName: font.faceName,
    wWeight: font.weight || FW_NORMAL, sSpacing: 0, crBackColor: 0, lcid, sStyle: 0, wKerning: 0,
    bUnderlineType: CFU_UNDERLINE, bAnimation: 0, bRevAuthor: 0,
});

/** The paragraph format a control of a style begins with. @param {number} style @returns {Format} */
export const formatOfStyle = style=>({ wEffects: 0, wNumbering: 0, dxStartIndent: 0,
    dxRightIndent: 0, dxOffset: 0, wAlignment: ALIGNMENTS[style & 3], cTabCount: 0, rgxTabs: [],
    dySpaceBefore: 0, dySpaceAfter: 0, dyLineSpacing: 0, bLineSpacingRule: 0, bOutlineLevel: 0,
    sStyle: 0, wBorderSpace: 0, wBorderWidth: 0, wBorders: 0, wShadingWeight: 0,
    wShadingStyle: 0, wNumberingStyle: 0, wNumberingTab: 0, wNumberingStart: 0 });
