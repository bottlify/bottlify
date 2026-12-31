/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The locale a program names to its C runtime: `language[_country][.page]`, by the English names
 * of both or Windows' three letters, or a page alone, which is the machine's locale by that page.
 */

import { englishNames } from '../kernel32/locale-data.js';
import { ANSI_PAGE, OEM_PAGE } from '../kernel32/locale.js';
import { localeByName, locales } from '../kernel32/locales.js';

/** @typedef {{ name: string, lcid: number, page: number }} NamedLocale  `name`: as answered. */

const MACHINE = 'en-US';
/** The runtime's own words for a language, past its name and its three letters. */
const LANGUAGES = new Map([['american', 'en-US'], ['american english', 'en-US'],
    ['american-english', 'en-US'], ['english-american', 'en-US'], ['english-us', 'en-US'],
    ['english-usa', 'en-US'], ['us', 'en-US'], ['usa', 'en-US'], ['chinese', 'zh-CN'],
    ['chinese-simplified', 'zh-CN'], ['chinese-traditional', 'zh-TW']]);
/** And for a country. */
const COUNTRIES = new Map([['america', 'US'], ['us', 'US'], ['usa', 'US'], ['united-states', 'US'],
    ['china', 'CN'], ['pr china', 'CN'], ['pr-china', 'CN'], ['taiwan', 'TW'], ['hong-kong', 'HK'],
    ['uk', 'GB'], ['britain', 'GB'], ['england', 'GB'], ['great britain', 'GB'], ['turkey', 'TR'],
    ['czech republic', 'CZ'], ['macedonia', 'MK'], ['korea', 'KR']]);

/** @typedef {import('../kernel32/locales.js').Locale} Locale */

/**
 * @param {Locale} locale @param {string} language  in lower case
 * @param {string | undefined} spoken  the locale one of the runtime's own words is
 * @param {boolean} letters  whether Windows' three may name it
 */
function speaks(locale, language, spoken, letters){
    if (spoken !== undefined)
    {
        return locale.name.startsWith(`${spoken.split('-')[0]}-`);
    }
    const its = englishNames(locale);
    return its.language.toLowerCase() === language
        || letters && its.languageLetters.toLowerCase() === language;
}

/** @param {Locale} locale @param {string} country @param {string | undefined} region */
function isIn(locale, country, region){
    if (region !== undefined)
    {
        return locale.name.endsWith(`-${region}`);
    }
    const its = englishNames(locale);
    return its.country.toLowerCase() === country || its.countryLetters.toLowerCase() === country;
}

/** @param {string} language @param {string | undefined} country */
function localeOf(language, country){
    const spoken = LANGUAGES.get(language);
    const region = country === undefined ? undefined : COUNTRIES.get(country);
    if (spoken !== undefined && country === undefined)
    {
        return localeByName(spoken);
    }
    // In LCID order a language's default country is the first.
    for (const locale of locales())
    {
        if (!locale.neutral && speaks(locale, language, spoken, country === undefined)
            && (country === undefined || isIn(locale, country, region)))
        {
            return locale;
        }
    }
    return null;
}

/**
 * @param {string} asked
 * @param {(page: number) => unknown} carried  a page this machine converts by, or null
 * @param {boolean} [tags]  whether `de-DE` is a name too, as from Visual C++ 2012 on
 * @returns {NamedLocale | null}
 */
export function namedLocale(asked, carried, tags = false){
    const [, words = '', country, suffix] =
        /^([^_.]*)(?:_([^.]*))?(?:\.(.*))?$/.exec(asked) ?? [];
    const tagged = tags && country === undefined ? localeByName(words) : null;
    const locale = words === '' ? country === undefined && suffix ? localeByName(MACHINE) : null
        : tagged ?? localeOf(words.toLowerCase(), country?.toLowerCase());
    if (!locale)
    {
        return null;
    }
    const page = suffix === undefined ? locale.ansi : /^acp$/i.test(suffix) ? locale.ansi || ANSI_PAGE
        : /^ocp$/i.test(suffix) ? locale.oem || OEM_PAGE : /^\d+$/.test(suffix) ? Number(suffix) : 0;
    if (page === 0 || !carried(page))
    {
        return null;
    }
    const { language, country: its } = englishNames(locale);
    return { lcid: locale.specific, page, name: tagged && suffix === undefined ? words
        : `${language}_${its}.${page}` };
}
