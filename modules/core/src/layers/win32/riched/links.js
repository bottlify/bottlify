/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The links EM_AUTOURLDETECT finds in a text. */

/** What a link starts with, as the documentation of EM_AUTOURLDETECT lists them. */
const PREFIX = new RegExp(`^(?:${['http:', 'https:', 'file:', 'mailto:', 'ftp:', 'gopher:',
    'nntp:', 'prospero:', 'telnet:', 'news:', 'wais:', 'outlook:', 'www\\.'].join('|')})`, 'i');

/**
 * The marks a link may hold but not end with, and may start after; every other character but
 * white space is a part of a word (Wine's editor tests, test_EM_AUTOURLDETECT).
 */
const MARK = /[-![\]{}()";:'?<>.,]/;
const SPACE = /\s/;

/** Where the word around a place starts, and where it ends. */
/** @param {string} text @param {number} at */
export const wordStart = (text, at)=>{
    let start = at;
    while (start > 0 && !SPACE.test(text[start - 1]))
    {
        start--;
    }
    return start;
};
/** @param {string} text @param {number} at */
export const wordEnd = (text, at)=>{
    let end = at;
    while (end < text.length && !SPACE.test(text[end]))
    {
        end++;
    }
    return end;
};

/**
 * The links of a stretch of text that cuts no word.
 *
 * @param {string} text @param {number} from @param {number} to
 * @returns {{ from: number, to: number }[]}
 */
export function linksIn(text, from, to){
    const links = [];
    for (let at = from; at < to; at++)
    {
        const fresh = at === from || SPACE.test(text[at - 1]) || MARK.test(text[at - 1]);
        const prefix = fresh ? PREFIX.exec(text.slice(at, at + 16)) : null;
        if (!prefix)
        {
            continue;
        }
        let end = wordEnd(text, at);
        while (MARK.test(text[end - 1]))
        {
            end--;
        }
        if (end > at + prefix[0].length)
        {
            links.push({ from: at, to: end });
            at = end - 1;
        }
    }
    return links;
}
