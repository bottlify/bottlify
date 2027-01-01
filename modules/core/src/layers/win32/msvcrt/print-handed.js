/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Why a printer's call came to the host where its code is the guest's (`inguest-print.js`), for
 * `calls-handed.js`: the first conversion of the format the code may not take, by its letter.
 * A double is there for its value alone, so its letter says only that it could have been it.
 */

/** A conversion: what is before its letter, and the letter. */
const CONVERSION = /%[-+ #0]*[\d*]*(?:\.[\d*]*)?((?:I64|I32|[hlwLjztIFN](?=[A-Za-z]))*)([A-Za-z])/g;

/** By the letter, kept: a name made at each call would be garbage. @type {Map<string, string>} */
const names = new Map();

/** @param {string | null} format  null where there is none @param {boolean} nowhere  no buffer */
export function whyPrinted(format, nowhere){
    if (format === null || nowhere)
    {
        return 'no format or no buffer';
    }
    CONVERSION.lastIndex = 0;
    /** What else it may have been: the text did not fit, or a slot past the window. */
    let found = 'its length';
    for (let match = CONVERSION.exec(format); match !== null; match = CONVERSION.exec(format))
    {
        const [, size, letter] = match;
        const isText = 'sScC'.includes(letter) && (size !== '' || letter < 'a');
        if (isText || !'diouxXscpn'.includes(letter))
        {
            found = letter;
            break;
        }
    }
    let name = names.get(found);
    if (name === undefined)
    {
        name = found.length > 1 ? found : `%${found}`;
        names.set(found, name);
    }
    return name;
}
