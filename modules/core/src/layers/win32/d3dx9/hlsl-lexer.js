/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * HLSL source as tokens.
 *
 * The text arrives from the preprocessor (`preprocess.js`), which has already
 * taken the comments out and run the directives, so what is left of the `#`
 * lines is `#pragma` and `#line`: the first is recorded and ignored, the second
 * moves the position the tokens that follow are reported at, which is how a
 * message about an included file names that file and its own line. The lexer
 * still reads `//` and `/* *\/` comments, because an effect's text reaches it
 * without a preprocessor in tests and in tools.
 *
 * Positions are 1-based, a tab is one column, and a token's `line` and `col`
 * are where it starts.
 */

/**
 * @typedef {Object} Position
 * @property {string} file
 * @property {number} line
 * @property {number} col
 */

/**
 * @typedef {Object} Token
 * @property {'ident' | 'int' | 'float' | 'string' | 'punct' | 'asm' | 'eof'} type
 * @property {string} text    The source text of the token (a string's, without quotes; an
 *     `asm` block's body as written, comments and all).
 * @property {number} value   A number's value; zero for the rest.
 * @property {string} suffix  A number's type suffix, lower case: 'f', 'h', 'l', 'u' or ''.
 * @property {Position} pos
 */

/** One diagnostic, in the shape the compiler reports them. */
export class HlslError extends Error {
    /**
     * @param {string} code       fxc's error code, 'X3000' and the like.
     * @param {string} message
     * @param {Position} pos
     */
    constructor(code, message, pos){
        super(message);
        this.name = 'HlslError';
        this.code = code;
        this.pos = pos;
    }
}

/**
 * A diagnostic as D3DX prints it: `file(line,col): error Xnnnn: text`.
 *
 * @param {{ code: string, message: string, pos: Position, severity?: string }} d
 */
export function formatDiagnostic(d){
    return `${d.pos.file}(${d.pos.line},${d.pos.col}): ${d.severity ?? 'error'} ${d.code}: `
        + `${d.message}`;
}

/** Punctuators, longest first so that `<<=` is not read as `<<` and `=`. */
const PUNCTUATORS = [
    '<<=', '>>=', '...',
    '++', '--', '&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '+=', '-=', '*=', '/=',
    '%=', '&=', '|=', '^=', '::', '->',
    '{', '}', '(', ')', '[', ']', ';', ',', ':', '?', '.', '+', '-', '*', '/', '%', '<', '>',
    '=', '!', '~', '&', '|', '^',
];

// Preserve the longest match among punctuators starting with the same character.
/** @type {Map<string, string[]>} */
const PUNCTUATION = new Map();
for (const token of PUNCTUATORS)
{
    const c = token[0];
    const group = PUNCTUATION.get(c) ?? [];
    group.push(token);
    PUNCTUATION.set(c, group);
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;

/**
 * Reads a number starting at `at`: hexadecimal, decimal, or floating point
 * with an optional exponent, and a type suffix.
 *
 * @param {string} text
 * @param {number} at
 * @returns {{ end: number, isFloat: boolean, value: number, suffix: string } | null}
 */
function readNumber(text, at){
    const hex = /^0[xX]([0-9a-fA-F]+)([uUlL]?)/.exec(text.slice(at, at + 20));
    if (hex)
    {
        return { end: at + hex[0].length, isFloat: false, value: parseInt(hex[1], 16),
            suffix: hex[2].toLowerCase() };
    }
    let i = at;
    while (DIGIT.test(text[i] ?? ''))
    {
        i++;
    }
    let isFloat = false;
    if (text[i] === '.')
    {
        isFloat = true;
        i++;
        while (DIGIT.test(text[i] ?? ''))
        {
            i++;
        }
    }
    if (i === at || (i === at + 1 && isFloat))
    {
        return null;
    }
    const exponent = /^[eE][+-]?[0-9]+/.exec(text.slice(i, i + 12));
    if (exponent)
    {
        isFloat = true;
        i += exponent[0].length;
    }
    const value = Number(text.slice(at, i));
    // f, h, l, u, and l and u together in either order (3lu).
    const written = /^(?:[uU][lL]|[lL][uU]|[fFhHlLuU])/.exec(text.slice(i, i + 2))?.[0] ?? '';
    const ends = written !== '' && !IDENT_PART.test(text[i + written.length] ?? '');
    const lower = ends ? written.toLowerCase() : '';
    const suffix = lower.includes('u') ? 'u' : lower;
    if (suffix === 'f' || suffix === 'h')
    {
        isFloat = true;
    }
    return { end: i + lower.length, isFloat, value, suffix };
}

/**
 * Splits a source into tokens, the last of which is the end of the text.
 *
 * @param {string} source
 * @param {string} [file]  What positions name; `#line` can change it.
 * @returns {{ tokens: Token[], pragmas: { text: string, pos: Position, at: number }[] }}
 *     A pragma's `at` is the token it stands before.
 * @throws {HlslError}
 */
export function tokenize(source, file = 'memory'){
    /** @type {Token[]} */
    const tokens = [];
    /** @type {{ text: string, pos: Position, at: number }[]} */
    const pragmas = [];
    let name = file;
    let line = 1;
    let lineStart = 0;
    let i = 0;
    let atLineStart = true;
    /** @param {number} at @returns {Position} */
    const here = at=>({ file: name, line, col: at - lineStart + 1 });
    /**
     * @param {Token['type']} type @param {string} text @param {number} start
     * @param {number} [value] @param {string} [suffix]
     */
    const push = (type, text, start, value = 0, suffix = '')=>{
        tokens.push({ type, text, value, suffix, pos: here(start) });
    };

    /**
     * After `asm`, its `{ ... }` as one token of the body between the braces: the body is
     * assembly, where `;` starts a comment and `1st` in one is no malformed number, and it
     * is handed to the assembler as written. A brace inside a comment does not count.
     *
     * @param {number} from  Just past `asm`.
     * @returns {number}  Where lexing goes on: past the closing brace, or `from` when no
     *     brace follows.
     */
    const assemblyBody = from=>{
        let j = from;
        while (j < source.length && /\s/.test(source[j]))
        {
            j++;
        }
        if (source[j] !== '{')
        {
            return from;
        }
        for (let k = from; k < j; k++)
        {
            if (source[k] === '\n')
            {
                line++;
                lineStart = k + 1;
            }
        }
        push('punct', '{', j);
        const bodyStart = j + 1;
        const bodyPos = here(bodyStart);
        let depth = 1;
        let k = bodyStart;
        while (k < source.length)
        {
            const c = source[k];
            if (c === ';' || (c === '/' && source[k + 1] === '/'))
            {
                while (k < source.length && source[k] !== '\n')
                {
                    k++;
                }
                continue;
            }
            if (c === '/' && source[k + 1] === '*')
            {
                const end = source.indexOf('*/', k + 2);
                k = end < 0 ? source.length : end + 2;
                continue;
            }
            if (c === '{' || c === '}')
            {
                depth += c === '{' ? 1 : -1;
                if (depth === 0)
                {
                    break;
                }
            }
            k++;
        }
        if (k >= source.length)
        {
            throw new HlslError('X3000', 'syntax error: unterminated asm block', bodyPos);
        }
        const body = source.slice(bodyStart, k);
        tokens.push({ type: 'asm', text: body, value: 0, suffix: '', pos: bodyPos });
        for (let m = bodyStart; m < k; m++)
        {
            if (source[m] === '\n')
            {
                line++;
                lineStart = m + 1;
            }
        }
        push('punct', '}', k);
        return k + 1;
    };

    while (i < source.length)
    {
        const c = source[i];
        if (c === '\n')
        {
            i++;
            line++;
            lineStart = i;
            atLineStart = true;
            continue;
        }
        if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v')
        {
            i++;
            continue;
        }
        if (c === '/' && source[i + 1] === '/')
        {
            while (i < source.length && source[i] !== '\n')
            {
                i++;
            }
            continue;
        }
        if (c === '/' && source[i + 1] === '*')
        {
            const end = source.indexOf('*/', i + 2);
            if (end < 0)
            {
                throw new HlslError('X3000', 'unterminated comment', here(i));
            }
            for (let j = i; j < end; j++)
            {
                if (source[j] === '\n')
                {
                    line++;
                    lineStart = j + 1;
                }
            }
            i = end + 2;
            continue;
        }
        if (c === '#' && atLineStart)
        {
            let end = source.indexOf('\n', i);
            if (end < 0)
            {
                end = source.length;
            }
            const directive = /^#\s*(\w+)\s*(.*?)\s*$/.exec(source.slice(i, end));
            const start = here(i);
            if (directive?.[1] === 'pragma')
            {
                pragmas.push({ text: directive[2], pos: start, at: tokens.length });
            }
            else if (directive?.[1] === 'line')
            {
                // `#line N "file"`: the next line is N, in that file.
                const target = /^(\d+)(?:\s+"([^"]*)")?/.exec(directive[2]);
                if (!target)
                {
                    throw new HlslError('X3000', 'syntax error: malformed #line', start);
                }
                // The newline ending this line moves to the line after it.
                line = Number(target[1]) - 1;
                if (target[2] !== undefined)
                {
                    name = target[2];
                }
            }
            else if (directive?.[1] !== undefined)
            {
                throw new HlslError('X3000',
                    `syntax error: unexpected directive '#${directive[1]}'`, start);
            }
            i = end;
            continue;
        }
        atLineStart = false;
        if (IDENT_START.test(c))
        {
            let j = i + 1;
            while (j < source.length && IDENT_PART.test(source[j]))
            {
                j++;
            }
            push('ident', source.slice(i, j), i);
            i = j;
            if (tokens[tokens.length - 1].text === 'asm')
            {
                i = assemblyBody(i);
            }
            continue;
        }
        if (DIGIT.test(c) || (c === '.' && DIGIT.test(source[i + 1] ?? '')))
        {
            const number = readNumber(source, i);
            if (number)
            {
                // `1.xxx` and `a.0` are not numbers followed by names; a letter
                // right after the digits that is not a suffix is a malformed literal.
                if (IDENT_PART.test(source[number.end] ?? ''))
                {
                    throw new HlslError('X3000',
                        `syntax error: malformed number '${source.slice(i,
                            number.end + 1)}'`, here(i));
                }
                push(number.isFloat ? 'float' : 'int', source.slice(i, number.end), i,
                    number.value, number.suffix);
                i = number.end;
                continue;
            }
        }
        if (c === '"')
        {
            let j = i + 1;
            let text = '';
            while (j < source.length && source[j] !== '"' && source[j] !== '\n')
            {
                if (source[j] === '\\' && j + 1 < source.length)
                {
                    j++;
                    const escaped = source[j];
                    text += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
                }
                else
                {
                    text += source[j];
                }
                j++;
            }
            if (source[j] !== '"')
            {
                throw new HlslError('X3000', 'syntax error: unterminated string', here(i));
            }
            push('string', text, i);
            i = j + 1;
            continue;
        }
        let punct;
        const candidates = PUNCTUATION.get(c);
        if (candidates)
        {
            for (let k = 0; k < candidates.length; k++)
            {
                if (source.startsWith(candidates[k], i))
                {
                    punct = candidates[k];
                    break;
                }
            }
        }
        if (!punct)
        {
            throw new HlslError('X3000', `syntax error: unexpected character '${c}'`, here(i));
        }
        push('punct', punct, i);
        i += punct.length;
    }
    tokens.push({ type: 'eof', text: '', value: 0, suffix: '', pos: here(i) });
    return { tokens, pragmas };
}
