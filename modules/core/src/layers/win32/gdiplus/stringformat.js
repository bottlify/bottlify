/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s string formats: how text is laid in a rectangle - its flags,
 * alignment along and across lines, trimming, hotkey prefix, tab stops,
 * digit substitution and the character ranges MeasureCharacterRanges
 * measures. The two generic formats are one object each, the same however
 * often a program asks for them, changed by whoever changes them and never
 * deleted - as GDI+'s are.
 */

import { Status, fn } from './kit.js';

/** StringFormatFlags of the generic typographic format. */
const TYPOGRAPHIC_FLAGS = 0x4 | 0x2000 | 0x4000;
/** StringTrimming. */
const StringTrimmingNone = 0;
const StringTrimmingCharacter = 1;
/** StringDigitSubstitute. */
const StringDigitSubstituteUser = 0;
/** How many character ranges a format measures at most. */
const MAX_RANGES = 32;

/**
 * @typedef {Object} StringFormat
 * @property {number} flags @property {number} align @property {number} lineAlign
 * @property {number} trimming @property {number} hotkey
 * @property {number} tabFirst @property {number[]} tabs
 * @property {number} digitLanguage @property {number} digitSubstitute
 * @property {[number, number][]} ranges  first character and length of each
 * @property {boolean} typographic  whether lines are laid without GDI+'s padding
 * @property {boolean} generic  one of the generic formats, never deleted
 */

/** @param {number} flags @param {boolean} typographic @returns {StringFormat} */
const fresh = (flags, typographic)=>({ flags, align: 0, lineAlign: 0,
    trimming: typographic ? StringTrimmingNone : StringTrimmingCharacter, hotkey: 0, tabFirst: 0,
    tabs: [], digitLanguage: 0, digitSubstitute: StringDigitSubstituteUser, ranges: [],
    typographic, generic: false });

/** @param {import('./kit.js').Kit} kit */
export function createStringFormatFunctions(kit){
    const { guest } = kit;
    const { Ok, InvalidParameter, NotImplemented, ValueOverflow } = Status;
    /** @param {number} at @returns {StringFormat | undefined} */
    const get = at=>kit.get(at, 'format');
    /** @type {Record<'default' | 'typographic', number>} */
    const generics = { default: 0, typographic: 0 };
    /** @param {'default' | 'typographic'} which @param {number} out */
    const generic = (which, out)=>{
        if (!out)
        {
            return InvalidParameter;
        }
        if (generics[which] === 0)
        {
            const format = which === 'typographic' ? fresh(TYPOGRAPHIC_FLAGS, true)
                : fresh(0, false);
            format.generic = true;
            generics[which] = kit.add('format', format);
        }
        guest.setPtr(out, generics[which]);
        return Ok;
    };
    /**
     * @param {(format: StringFormat, args: number[]) => number} body
     * @returns {(args: number[]) => number}
     */
    const onFormat = body=>([at, ...rest])=>{
        const format = get(at);
        return format ? body(format, rest) : InvalidParameter;
    };
    /** @param {string} sig @param {keyof StringFormat} key @param {number} high */
    const setter = (sig, key, high)=>fn(sig, onFormat((format, [value])=>{
        if ((value >>> 0) > high)
        {
            return InvalidParameter;
        }
        /** @type {any} */ (format)[key] = value >>> 0;
        return Ok;
    }));
    /** @param {string} sig @param {keyof StringFormat} key */
    const getter = (sig, key)=>fn(sig, onFormat((format, [out])=>{
        if (!out)
        {
            return InvalidParameter;
        }
        guest.set32(out, /** @type {number} */ (format[key]));
        return Ok;
    }));

    const functions = {
        /** The language is not kept: digits substitute as the user's do. */
        GdipCreateStringFormat: fn('Status GdipCreateStringFormat(INT flags, LANGID language, '
            + 'GpStringFormat **format)', ([flags, , out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            kit.add('format', fresh(flags >>> 0, false), out);
            return Ok;
        }),
        GdipStringFormatGetGenericDefault: fn('Status GdipStringFormatGetGenericDefault('
            + 'GpStringFormat **format)', ([out])=>generic('default', out)),
        GdipStringFormatGetGenericTypographic: fn('Status GdipStringFormatGetGenericTypographic('
            + 'GpStringFormat **format)', ([out])=>generic('typographic', out)),
        GdipCloneStringFormat: fn('Status GdipCloneStringFormat(const GpStringFormat *format, '
            + 'GpStringFormat **clone)', onFormat((format, [out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            kit.add('format', { ...format, tabs: [...format.tabs],
                ranges: format.ranges.map(([a, b])=>[a, b]), generic: false }, out);
            return Ok;
        })),
        /** a generic one stays. */
        GdipDeleteStringFormat: fn('Status GdipDeleteStringFormat(GpStringFormat *format)',
            ([at])=>{
                const format = get(at);
                if (!format)
                {
                    return InvalidParameter;
                }
                if (!format.generic)
                {
                    kit.remove(at, 'format');
                }
                return Ok;
            }),
        GdipSetStringFormatFlags: fn('Status GdipSetStringFormatFlags(GpStringFormat *format, '
            + 'INT flags)', onFormat((format, [flags])=>{
            format.flags = flags >>> 0;
            return Ok;
        })),
        GdipGetStringFormatFlags: getter('Status GdipGetStringFormatFlags('
            + 'const GpStringFormat *format, INT *flags)', 'flags'),
        GdipSetStringFormatAlign: setter('Status GdipSetStringFormatAlign(GpStringFormat *format, '
            + 'StringAlignment align)', 'align', 2),
        GdipGetStringFormatAlign: getter('Status GdipGetStringFormatAlign('
            + 'const GpStringFormat *format, StringAlignment *align)', 'align'),
        GdipSetStringFormatLineAlign: setter('Status GdipSetStringFormatLineAlign('
            + 'GpStringFormat *format, StringAlignment align)', 'lineAlign', 2),
        GdipGetStringFormatLineAlign: getter('Status GdipGetStringFormatLineAlign('
            + 'const GpStringFormat *, StringAlignment *)', 'lineAlign'),
        GdipSetStringFormatTrimming: setter('Status GdipSetStringFormatTrimming('
            + 'GpStringFormat *format, StringTrimming trimming)', 'trimming', 5),
        GdipGetStringFormatTrimming: getter('Status GdipGetStringFormatTrimming('
            + 'GpStringFormat *format, StringTrimming *trimming)', 'trimming'),
        GdipSetStringFormatHotkeyPrefix: setter('Status GdipSetStringFormatHotkeyPrefix('
            + 'GpStringFormat *format, INT prefix)', 'hotkey', 2),
        GdipGetStringFormatHotkeyPrefix: getter('Status GdipGetStringFormatHotkeyPrefix('
            + 'const GpStringFormat *format, INT *prefix)', 'hotkey'),
        /**
         * A negative first offset with stops is NotImplemented, as GDI+
         * answers; a negative count sets nothing.
         */
        GdipSetStringFormatTabStops: fn('Status GdipSetStringFormatTabStops('
            + 'GpStringFormat *format, REAL firstTabOffset, INT count, const REAL *tabStops)',
        onFormat((format, [first, count, tabs])=>{
            if (!tabs)
            {
                return InvalidParameter;
            }
            const offset = kit.real(first);
            if ((count | 0) <= 0)
            {
                return Ok;
            }
            if (offset < 0)
            {
                return NotImplemented;
            }
            format.tabFirst = offset;
            format.tabs = kit.f32s(tabs, count | 0);
            return Ok;
        })),
        GdipGetStringFormatTabStops: fn('Status GdipGetStringFormatTabStops('
            + 'const GpStringFormat *format, INT count, REAL *firstTabOffset, REAL *tabStops)',
        onFormat((format, [count, first, tabs])=>{
            if (!first || !tabs)
            {
                return InvalidParameter;
            }
            guest.setF32(first, format.tabFirst);
            if ((count | 0) > 0)
            {
                kit.putF32s(tabs, format.tabs.slice(0, count | 0));
            }
            return Ok;
        })),
        GdipGetStringFormatTabStopCount: fn('Status GdipGetStringFormatTabStopCount('
            + 'const GpStringFormat *format, INT *count)', onFormat((format, [out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            guest.set32(out, format.tabs.length);
            return Ok;
        })),
        GdipSetStringFormatDigitSubstitution: fn('Status GdipSetStringFormatDigitSubstitution('
            + 'GpStringFormat *format, LANGID language, StringDigitSubstitute substitute)',
        onFormat((format, [language, substitute])=>{
            format.digitLanguage = language & 0xffff;
            format.digitSubstitute = substitute >>> 0;
            return Ok;
        })),
        /** either may be NULL. */
        GdipGetStringFormatDigitSubstitution: fn('Status GdipGetStringFormatDigitSubstitution('
            + 'const GpStringFormat *format, LANGID *language, StringDigitSubstitute *substitute)',
        onFormat((format, [language, substitute])=>{
            if (language !== 0)
            {
                guest.set16(language, format.digitLanguage);
            }
            if (substitute !== 0)
            {
                guest.set32(substitute, format.digitSubstitute);
            }
            return Ok;
        })),
        /** 32 at most. */
        GdipSetStringFormatMeasurableCharacterRanges: fn(
            'Status GdipSetStringFormatMeasurableCharacterRanges('
            + 'GpStringFormat *format, INT count, const CharacterRange *ranges)',
            onFormat((format, [count, ranges])=>{
                if ((count | 0) > 0 && !ranges)
                {
                    return InvalidParameter;
                }
                if ((count | 0) > MAX_RANGES)
                {
                    return ValueOverflow;
                }
                const values = (count | 0) > 0 ? kit.i32s(ranges, (count | 0) * 2) : [];
                format.ranges = Array.from({ length: Math.max(0, count | 0) }, (_, i)=>
                /** @type {[number, number]} */ ([values[i * 2], values[i * 2 + 1]]));
                return Ok;
            })),
        GdipGetStringFormatMeasurableCharacterRangeCount: fn(
            'Status GdipGetStringFormatMeasurableCharacterRangeCount('
            + 'const GpStringFormat *format, INT *count)', onFormat((format, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, format.ranges.length);
                return Ok;
            })),
    };
    /** The generic default format, made once: what a call with no format lays text by. */
    const defaultFormat = ()=>{
        if (generics.default === 0)
        {
            const format = fresh(0, false);
            format.generic = true;
            generics.default = kit.add('format', format);
        }
        return /** @type {StringFormat} */ (get(generics.default));
    };
    return { functions, get, defaultFormat };
}
