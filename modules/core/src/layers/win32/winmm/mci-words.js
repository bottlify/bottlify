/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What MCI and its drivers share: the error codes an answer carries, and how a
 * command string's words, keywords and integers are read.
 */

/** MCIERR_*, MCIERR_BASE (256) up. */
export const MCIERR = Object.freeze({
    INVALID_DEVICE_ID: 257,
    UNRECOGNIZED_KEYWORD: 259,
    UNRECOGNIZED_COMMAND: 261,
    HARDWARE: 262,
    INVALID_DEVICE_NAME: 263,
    OUT_OF_MEMORY: 264,
    CANNOT_LOAD_DRIVER: 266,
    MISSING_COMMAND_STRING: 267,
    PARAM_OVERFLOW: 268,
    BAD_INTEGER: 270,
    MISSING_PARAMETER: 273,
    UNSUPPORTED_FUNCTION: 274,
    FILE_NOT_FOUND: 275,
    CANNOT_USE_ALL: 279,
    MULTIPLE: 280,
    EXTENSION_NOT_FOUND: 281,
    OUTOFRANGE: 282,
    DEVICE_TYPE_REQUIRED: 287,
    DUPLICATE_ALIAS: 289,
    BAD_CONSTANT: 290,
    MISSING_DEVICE_NAME: 292,
    INVALID_FILE: 296,
    NULL_PARAMETER_BLOCK: 297,
    NEW_REQUIRES_ALIAS: 299,
    NOTIFY_ON_AUTO_OPEN: 300,
    NONAPPLICABLE_FUNCTION: 302,
    WAVE_OUTPUTSUNSUITABLE: 326,
    WAVE_INPUTSUNSUITABLE: 328,
});

/**
 * A command string's words, quotes taken off.
 *
 * @param {string} command
 */
export const mciWords = command=>(command.trim().match(/"[^"]*"|\S+/g) ?? [])
    .map(word=>word.replace(/^"(.*)"$/, '$1'));

/** @param {string[]} words @param {string} keyword  in any case */
export const keywordAt = (words, keyword)=>
    words.findIndex(word=>word.toLowerCase() === keyword);

/**
 * The word after a keyword, undefined where it is not among them.
 *
 * @param {string[]} words @param {string} keyword
 */
export const wordAfter = (words, keyword)=>{
    const at = keywordAt(words, keyword);
    return at >= 0 ? words[at + 1] : undefined;
};

/**
 * An integer as MCI's parser reads one: decimal, or up to four bytes with colons
 * between, least significant first (`220:5` is 220 + 5 * 256); no hexadecimal.
 *
 * @param {string | undefined} word
 * @returns {number | null}
 */
export function mciInteger(word){
    if (word === undefined)
    {
        return null;
    }
    if (/^-?\d+$/.test(word))
    {
        return Number.parseInt(word, 10);
    }
    const parts = word.split(':');
    if (parts.length > 4 || !/\d/.test(word)
        || !parts.every(part=>/^\d*$/.test(part) && Number(part) <= 255))
    {
        return null;
    }
    return parts.reduce((value, part, at)=>value + Number(part) * 2 ** (8 * at), 0);
}
