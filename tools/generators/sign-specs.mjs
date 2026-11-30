/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Moves each host function's signature from the comment over its spec into
 * the spec, as `sig`, and takes out of the spec what the signature derives.
 *
 * A spec is declared once: `sig: 'BOOL BitBlt(HDC hdc, ...)'`, from which the
 * bridge reads `argBytes`, `quadwords`, `floats`, `structs`, `addresses`,
 * `sizes` and `returns` (`shapeOf`, system/signature.js). For each spec that
 * has a signature comment over it - an object with a `handler`, an `invoke`
 * or an `argBytes`, as the value of a key or as an element of a method table -
 * this
 *
 *   - adds `sig` to it, and to the specs beside it that the comment is also
 *     written for (`CreateFile` over `CreateFileA` and `CreateFileW`, `A/W`);
 *   - removes each field it names that the signature derives to the same
 *     value (one that differs, or is computed, stays: it is the spec's to say
 *     and the report lists it);
 *   - removes the signature from the comment, and the comment where nothing
 *     else is in it.
 *
 * A spec made by a helper, an alias, a comment that holds another signature
 * of the same object, are left as they are: by hand.
 *
 *     node tools/generators/sign-specs.mjs [--write] [path...]
 *
 * Without paths it reads every layer's sources. Without `--write` it only
 * reports.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';
import { checkReturns } from '../checks/check-wide-arguments.mjs';
import {
    SHAPE_FIELDS, declarationOf, namesOf, partsOf, pointersOf,
} from '../../modules/core/src/system/signature.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LAYERS = join(ROOT, 'modules', 'core', 'src', 'layers');

/** The widest line the code is written to. */
const WIDTH = 100;

/** A signature's first line: its result's type, then the name and `(`. */
const SIGNATURE = /^((?:[A-Za-z_]\w*\s*\**\s+)+?\**)\s*(\w+(?:\/\w+)*)\s*\(/;

/**
 * @typedef {Object} Edit
 * @property {number} start
 * @property {number} end
 * @property {string} text
 */

/**
 * @typedef {Object} Report
 * @property {number} signed  Specs given a `sig`.
 * @property {number} removed  Fields taken out as the signature derives them.
 * @property {{ spec: string, field: string, written: string, derived: string }[]} overrides
 *     Fields that stay: they differ from what the signature derives.
 * @property {string[]} skipped  Specs with a comment this does not move, and why.
 */

/**
 * The value of an expression that is a literal (a number, a string, an array
 * or object of them), or undefined for any other.
 *
 * @param {ts.Expression} node
 * @returns {unknown}
 */
function literalOf(node){
    if (ts.isNumericLiteral(node))
    {
        return Number(node.text);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    {
        return node.text;
    }
    if (ts.isArrayLiteralExpression(node))
    {
        const items = node.elements.map(one=>literalOf(one));
        return items.includes(undefined) ? undefined : items;
    }
    if (ts.isObjectLiteralExpression(node))
    {
        /** @type {Record<string, unknown>} */
        const made = {};
        for (const property of node.properties)
        {
            if (!ts.isPropertyAssignment(property)
                || !(ts.isIdentifier(property.name) || ts.isNumericLiteral(property.name)
                    || ts.isStringLiteral(property.name)))
            {
                return undefined;
            }
            const value = literalOf(property.initializer);
            if (value === undefined)
            {
                return undefined;
            }
            made[property.name.text] = value;
        }
        return made;
    }
    return undefined;
}

/** @param {ts.PropertyName | ts.Node} name @returns {string | undefined} */
const keyOf = name=>{
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    {
        return name.text;
    }
    // A key made of a prefix and a name (`[`${prefix}CreateThreadPump`]`): `*` and the name.
    return ts.isComputedPropertyName(name) && ts.isTemplateExpression(name.expression)
        && name.expression.templateSpans.length === 1
        && name.expression.templateSpans[0].literal.text !== ''
        ? `*${name.expression.templateSpans[0].literal.text}` : undefined;
};

/**
 * Whether a signature's names (`namesOf`) include a key: the same name, or the name a prefixed
 * key (`*CreateThreadPump`) ends with.
 *
 * @param {string[]} names @param {string} key
 */
const includesKey = (names, key)=>(key.startsWith('*')
    ? names.some(name=>name.endsWith(key.slice(1))) : names.includes(key));

/**
 * The value of a field as the bridge compares it: an empty list or map is
 * none, and `'ptr'` is `'pointer'`.
 *
 * @param {string} field @param {unknown} value
 */
function normalized(field, value){
    if (field === 'returns')
    {
        return value === 'ptr' ? 'pointer' : value;
    }
    const empty = Array.isArray(value) ? value.length === 0
        : value !== null && typeof value === 'object' && Object.keys(value).length === 0;
    return empty ? undefined : value;
}

/**
 * The signature as a string literal, broken at its commas where one line
 * would pass the width.
 *
 * @param {string} sig @param {number} column  Where the literal starts.
 * @param {string} indent  Of the lines it continues on.
 */
function literalText(sig, column, indent){
    const quote = text=>`'${text.replace(/[\\']/g, '\\$&')}'`;
    const whole = `sig: ${quote(sig)}`;
    if (column + whole.length + 1 <= WIDTH)
    {
        return whole;
    }
    /** @type {string[]} */
    const lines = [];
    let line = '';
    let start = column + 'sig: '.length;
    for (const word of sig.split(/(?<=, )/))
    {
        if (line && start + `${quote(line + word)} +`.length > WIDTH)
        {
            lines.push(line);
            line = '';
            start = indent.length + 6;
        }
        line += word;
    }
    lines.push(line);
    return `sig: ${lines.map((each, at)=>`${at > 0 ? `${indent}    + ` : ''}${quote(each)}`)
        .join('\n')}`;
}

/**
 * What one spec's comment gives it, or why not.
 *
 * @param {string} text @param {ts.SourceFile} file @param {ts.ObjectLiteralExpression} spec
 * @param {ts.Node} holder  The key's property, or the spec itself in a table.
 * @param {string} key
 * @returns {{ sig: string, names: string[], comment: ts.CommentRange, lines: string[],
 *     at: [number, number], said: string | null } | string}
 */
function commentOf(text, file, spec, holder, key){
    const ranges = ts.getLeadingCommentRanges(text, holder.getFullStart()) ?? [];
    const comment = ranges.filter(one=>text.startsWith('/**', one.pos)).at(-1);
    if (!comment)
    {
        return 'no comment';
    }
    // The comment must be the last thing before the key, only blank lines after it.
    if (text.slice(comment.end, holder.getStart()).trim() !== '')
    {
        return 'another comment between';
    }
    const raw = text.slice(comment.pos + 3, comment.end - 2).split(/\r?\n/);
    // The line `*/` closes is not one of the comment's.
    if (raw.length > 1 && raw.at(-1)?.trim() === '')
    {
        raw.pop();
    }
    const lines = raw.map((line, at)=>(at === 0 ? line.trim() : line.replace(/^\s*\*? ?/, '')));
    /** @type {{ at: number, name: string, written: string }[]} */
    const found = [];
    for (let at = 0; at < lines.length; at++)
    {
        const one = SIGNATURE.exec(lines[at]);
        if (one && includesKey(namesOf(one[2]), key))
        {
            found.push({ at, name: one[2], written: one[0] });
        }
    }
    if (found.length === 0)
    {
        return 'no signature of its name';
    }
    if (found.length > 1)
    {
        return 'two signatures of its name';
    }
    const [{ at: first }] = found;
    // The signature runs to the parenthesis that closes it, over as many lines as it takes.
    let depth = 0;
    let last = -1;
    let sig = '';
    walk: for (let at = first; at < lines.length; at++)
    {
        sig += `${at === first ? '' : ' '}${lines[at].trim()}`;
        for (const char of lines[at].slice(at === first ? lines[at].indexOf('(') : 0))
        {
            if (char === '(')
            {
                depth++;
            }
            else if (char === ')' && --depth === 0)
            {
                last = at;
                break walk;
            }
        }
    }
    if (last < 0)
    {
        return 'a signature that does not close';
    }
    // After its `)` on its last line a signature has a `;`, or a sentence set off by a colon
    // or a dash, which the comment keeps.
    const closed = lines[last].lastIndexOf(')');
    const tail = lines[last].slice(closed + 1).replace(/^;/, '').trim();
    const said = /^(?::|--|—|-)\s*(\S.*)$/.exec(tail)?.[1];
    if (tail !== '' && said === undefined)
    {
        return 'prose after the signature on its line';
    }
    // Up to the parenthesis that closes it: what follows is the comment's.
    let level = 0;
    const end = [...sig].findIndex(char=>{
        level += char === '(' ? 1 : char === ')' ? -1 : 0;
        return char === ')' && level === 0;
    });
    sig = sig.slice(0, end + 1).replace(/\s+/g, ' ').trim();
    try
    {
        partsOf(sig);
    }
    catch (e){
        return `not a signature: ${e instanceof Error ? e.message : String(e)}`;
    }
    // Another signature in the comment, of a spec beside this one, is for that spec: by hand.
    const parent = ts.isPropertyAssignment(holder) ? holder.parent : null;
    const siblings = new Set(parent
        ? parent.properties.map(property=>keyOf(property.name ?? property)) : []);
    for (let at = 0; at < lines.length; at++)
    {
        if (at >= first && at <= last)
        {
            continue;
        }
        const one = SIGNATURE.exec(lines[at]);
        if (one && namesOf(one[2]).some(name=>siblings.has(name)))
        {
            return 'a second signature in the comment';
        }
    }
    void file;
    void spec;
    return { sig, names: namesOf(partsOf(sig).name), comment, lines, at: [first, last],
        said: said === undefined ? null : `${said[0].toUpperCase()}${said.slice(1)}` };
}

/** What makes an object a host function's spec, beside a `sig`. */
const SPEC_PROPERTIES = new Set(['handler', 'invoke', 'argBytes', 'guest', 'long', 'code',
    'returns',
    'convention', 'lastError']);

/**
 * Whether an object is a host function's spec: it has the property that makes
 * it one.
 *
 * @param {ts.Node} node
 * @returns {node is ts.ObjectLiteralExpression}
 */
const isSpec = node=>ts.isObjectLiteralExpression(node) && node.properties.some(property=>{
    const name = keyOf(property.name ?? property);
    // A spread of a helper's call is a spec made by it (`...fn(12, handler)`).
    return (name !== undefined && SPEC_PROPERTIES.has(name))
        || (ts.isSpreadAssignment(property) && ts.isCallExpression(property.expression));
});

/**
 * The edits that give one spec its `sig` and take out what it derives.
 *
 * @param {string} text @param {ts.ObjectLiteralExpression} spec @param {string} sig
 * @param {string} label  The spec's name, for the report.
 * @param {boolean} method  A table's method: its interface pointer first.
 * @param {Report} report
 * @returns {Edit[]}
 */
export function signing(text, spec, sig, label, method, report){
    const thiscall = spec.properties.some(property=>ts.isPropertyAssignment(property)
        && keyOf(property.name) === 'convention'
        && literalOf(property.initializer) === 'thiscall');
    const derived = /** @type {Record{string, unknown}} */ (/** @type {unknown} */ (
        declarationOf(sig, { method, thiscall })));
    /** @type {Edit[]} */
    const edits = [];
    const props = spec.properties;
    const sameLine = props.length > 0
        && text.slice(spec.getStart(), props[props.length - 1].getEnd()).indexOf('\n') < 0;
    /** @type {Set<ts.ObjectLiteralElementLike>} */
    const gone = new Set();
    for (const property of props)
    {
        const field = ts.isPropertyAssignment(property) ? keyOf(property.name) : undefined;
        if (field === undefined || !SHAPE_FIELDS.includes(field))
        {
            continue;
        }
        const written = literalOf(property.initializer);
        const want = normalized(field, derived[field]);
        if (written !== undefined
            && JSON.stringify(normalized(field, written)) === JSON.stringify(want))
        {
            // A comment on the field says why: it stays with its field.
            const lineEnd = text.indexOf('\n', property.getEnd());
            const after = text.slice(property.getEnd(), lineEnd < 0 ? text.length : lineEnd);
            const following = props[props.indexOf(property) + 1];
            const between = following ? text.slice(property.getEnd(), following.getStart()) : ',';
            // Nothing of the field's own beside it: no comment before or after.
            if (text.slice(property.getFullStart(), property.getStart()).trim() === ''
                && (/^\s*,?\s*$/.test(after) || /^,[ \t]*$/.test(between)))
            {
                gone.add(property);
                continue;
            }
        }
        report.overrides.push({ spec: label, field,
            written: written === undefined ? property.initializer.getText()
                : JSON.stringify(written),
            derived: JSON.stringify(want) ?? 'none' });
    }
    const first = props[0];
    const indent = first ? ' '.repeat(ts.getLineAndCharacterOfPosition(
        spec.getSourceFile(), first.getStart()).character) : '';
    const where = first ? ts.getLineAndCharacterOfPosition(
        spec.getSourceFile(), first.getStart()).character : 0;
    /** @type {number | null} where the first property's lines began, once they are gone */
    let firstLines = null;
    const lastKept = props.findLastIndex(property=>!gone.has(property));
    for (const property of gone)
    {
        const at = props.indexOf(property);
        if (at > lastKept)
        {
            // The properties after the last one that stays go as one piece, with the
            // comma that joined them to it.
            if (at === lastKept + 1)
            {
                edits.push({ start: lastKept >= 0 ? props[lastKept].getEnd() : property.getStart(),
                    end: props[props.length - 1].getEnd(), text: '' });
            }
            report.removed++;
            continue;
        }
        const next = props[at + 1];
        let start = property.getStart();
        let end = property.getEnd();
        if (next)
        {
            end = next.getStart();
            const lineStart = text.lastIndexOf('\n', start) + 1;
            if (text.slice(lineStart, start).trim() === '' && text.slice(end - 1, end) !== ''
                && text.slice(property.getEnd(), next.getStart()).includes('\n'))
            {
                // Alone on its line(s): the lines go.
                start = lineStart;
                end = text.indexOf('\n', property.getEnd()) + 1;
                if (at === 0)
                {
                    firstLines = lineStart;
                }
            }
        }
        else if (at > 0)
        {
            start = props[at - 1].getEnd();
        }
        edits.push({ start, end, text: '' });
        report.removed++;
    }
    const kept = props.filter(property=>!gone.has(property));
    const literal = literalText(sig, where, indent);
    if (!first)
    {
        edits.push({ start: spec.getStart() + 1, end: spec.getEnd() - 1, text: ` ${literal} ` });
    }
    else if (sameLine)
    {
        // An object written on one line: the signature on the line that fits it, or lines
        // of its own.
        const room = literal.includes('\n') || where + literal.length + 2 > WIDTH;
        const lead = room ? `\n${indent}    ` : '';
        const tail = room && kept.length > 0 ? `,\n${indent}    ` : ', ';
        edits.push({ start: first.getStart(), end: first.getStart(),
            text: `${lead}${literal.replace(/\n/g, `\n${room ? '    ' : ''}`)}${kept.length > 0 ? tail : ''}` });
    }
    else if (firstLines !== null)
    {
        edits.push({ start: firstLines, end: firstLines, text: `${indent}${literal},\n` });
    }
    else
    {
        edits.push({ start: first.getStart(), end: first.getStart(),
            text: `${literal},\n${indent}` });
    }
    report.signed++;
    return edits;
}

/**
 * A file's text with each signature comment over a spec moved into it.
 *
 * @param {string} source
 * @param {string} [name]
 * @returns {{ text: string, report: Report }}
 */
export function signSpecs(source, name = 'file.js'){
    const crlf = source.includes('\r\n');
    const text = crlf ? source.replace(/\r\n/g, '\n') : source;
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    /** @type {Report} */
    const report = { signed: 0, removed: 0, overrides: [], skipped: [] };
    /** @type {Edit[]} */
    const edits = [];
    /** @type {Set<ts.Node>} */
    const done = new Set();
    /** @param {ts.Node} node */
    const visit = node=>{
        if (isSpec(node))
        {
            const parent = node.parent;
            const holder = ts.isPropertyAssignment(parent) ? parent
                : ts.isArrayLiteralExpression(parent) ? node : null;
            const key = holder === null ? undefined
                : ts.isPropertyAssignment(holder) ? keyOf(holder.name)
                    : literalOf(/** @type {ts.Expression} */ (
                        /** @type {ts.PropertyAssignment | undefined} */ (node.properties.find(
                            one=>ts.isPropertyAssignment(one) && keyOf(one.name) === 'name'))
                            ?.initializer ?? node)) ;
            if (holder && typeof key === 'string' && !done.has(node))
            {
                const label = `${name}:${key}`;
                const given = commentOf(text, file, node, holder, key);
                if (typeof given === 'string')
                {
                    if (given !== 'no comment' && given !== 'no signature of its name')
                    {
                        report.skipped.push(`${label}: ${given}`);
                    }
                }
                else
                {
                    const method = ts.isArrayLiteralExpression(parent);
                    edits.push(...signing(text, node, given.sig, label, method, report));
                    done.add(node);
                    // The specs beside it the comment is also written for.
                    if (ts.isPropertyAssignment(holder))
                    {
                        const base = partsOf(given.sig).name.split('/')[0];
                        const twins = new Set([...given.names, base, `${base}A`, `${base}W`]);
                        for (const other of holder.parent.properties)
                        {
                            const otherKey = ts.isPropertyAssignment(other)
                                ? keyOf(other.name) : undefined;
                            if (other !== holder && ts.isPropertyAssignment(other)
                                && otherKey !== undefined && twins.has(otherKey)
                                && isSpec(other.initializer) && !done.has(other.initializer)
                                && typeof commentOf(text, file, other.initializer, other,
                                    otherKey) === 'string')
                            {
                                edits.push(...signing(text, other.initializer, given.sig,
                                    `${name}:${otherKey}`, false, report));
                                done.add(other.initializer);
                            }
                        }
                    }
                    // The comment without the signature.
                    const [from, to] = given.at;
                    const rest = [...given.lines.slice(0, from),
                        ...given.said === null ? [] : [given.said],
                        ...given.lines.slice(to + 1)];
                    const empty = rest.every(line=>line.trim() === '');
                    const { comment } = given;
                    if (empty)
                    {
                        const lineStart = text.lastIndexOf('\n', comment.pos) + 1;
                        const lone = text.slice(lineStart, comment.pos).trim() === '';
                        edits.push({ start: lone ? lineStart : comment.pos,
                            end: lone ? text.indexOf('\n', comment.end) + 1
                                : text.slice(comment.end).search(/\S/) + comment.end,
                            text: '' });
                    }
                    else
                    {
                        const lead = given.lines.slice(0, from);
                        const after = given.lines.slice(to + 1);
                        // The blank line that set the signature apart goes with it.
                        if (given.said === null && after[0]?.trim() === '')
                        {
                            after.shift();
                        }
                        else if (given.said === null && lead.at(-1)?.trim() === '')
                        {
                            lead.pop();
                        }
                        const kept = [...lead, ...given.said === null ? [] : [given.said],
                            ...after];
                        while (kept.at(-1)?.trim() === '')
                        {
                            kept.pop();
                        }
                        const start = comment.pos;
                        const column = ts.getLineAndCharacterOfPosition(file, start).character;
                        const pad = ' '.repeat(column);
                        const head = kept[0].trim() === '' ? kept.slice(1) : kept;
                        const body = head.map(line=>`${pad} * ${line}`.trimEnd());
                        const oneLine = body.length === 1;
                        edits.push({ start, end: comment.end,
                            text: oneLine ? `/** ${head[0].trim()} */`
                                : `/**\n${body.join('\n')}\n${pad} */` });
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    let out = text;
    for (const edit of edits.sort((a, b)=>b.start - a.start || b.end - a.end))
    {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    return { text: crlf ? out.replace(/\n/g, '\r\n') : out, report };
}

/**
 * A comment's signature blocks: each line that begins a signature and runs to
 * its closing parenthesis, with the sentence after it that a colon or dash
 * sets off (the comment keeps that).
 *
 * @param {string[]} lines
 * @returns {{ first: number, last: number, sig: string, names: string[], said: string | null }[]}
 */
export function blocksOf(lines){
    /** @type {{ first: number, last: number, sig: string, names: string[], said: string | null }[]} */
    const blocks = [];
    for (let first = 0; first < lines.length; first++)
    {
        const one = SIGNATURE.exec(lines[first]);
        // A result type begins it, not a word of the prose (`those under an enumerator (`).
        if (!one || !/^(?:(?:const|unsigned|signed|struct|enum)\s+)*(?:[A-Z][A-Z0-9_]*|void|int|char|short|long|float|double|bool|\w+_t)\b/
            .test(one[1].trim()))
        {
            continue;
        }
        let level = 0;
        let last = -1;
        let sig = '';
        walk: for (let at = first; at < lines.length; at++)
        {
            sig += `${at === first ? '' : ' '}${lines[at].trim()}`;
            for (const char of lines[at].slice(at === first ? lines[at].indexOf('(') : 0))
            {
                level += char === '(' ? 1 : char === ')' ? -1 : 0;
                if (char === ')' && level === 0)
                {
                    last = at;
                    break walk;
                }
            }
        }
        if (last < 0)
        {
            continue;
        }
        const tail = lines[last].slice(lines[last].lastIndexOf(')') + 1).replace(/^;/, '').trim();
        let said = /^(?::|--|—|-)\s*(\S.*)$/.exec(tail)?.[1];
        if (said === undefined && tail !== '')
        {
            // A sentence that goes on after the signature (`), and the W form`): the comment keeps
            // what it says, but for the pointing at the other spelling.
            const rest = tail.replace(/^[,.;]\s*/, '').replace(/^(?:and|or)\s+/i, '');
            if (rest === tail)
            {
                continue;
            }
            said = /^(?:the\s+)?(?:W|A|wide|ANSI)(?:\s+form|\s+spelling)?\.?$/i.test(rest)
                ? undefined : rest;
        }
        let depth = 0;
        const end = [...sig].findIndex(char=>{
            depth += char === '(' ? 1 : char === ')' ? -1 : 0;
            return char === ')' && depth === 0;
        });
        sig = sig.slice(0, end + 1).replace(/\s+/g, ' ').trim();
        blocks.push({ first, last, sig, names: namesOf(one[2]),
            said: !said ? null : `${said[0].toUpperCase()}${said.slice(1)}` });
        first = last;
    }
    return blocks;
}

/**
 * Where a spec of the file is, by its key: a property of an object that holds
 * specs (another property of it is one made as an object with a `handler`),
 * whatever its value is made of.
 *
 * @param {ts.SourceFile} file
 * @returns {Map<string, ts.PropertyAssignment[]>}
 */
function specsByKey(file){
    /** @type {Map<string, ts.PropertyAssignment[]>} */
    const found = new Map();
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isObjectLiteralExpression(node)
            && node.properties.some(property=>ts.isPropertyAssignment(property)
                && isSpec(property.initializer)))
        {
            for (const property of node.properties)
            {
                const key = ts.isPropertyAssignment(property) ? keyOf(property.name) : undefined;
                if (key !== undefined && ts.isPropertyAssignment(property))
                {
                    found.set(key, [...found.get(key) ?? [], property]);
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
}

/**
 * Gives a spec made some other way than as an object - a helper's call, an
 * alias, an object kept in a constant - its signature, as `signed(sig, spec)`.
 *
 * @param {string} text @param {ts.Expression} expression @param {string} sig
 * @returns {Edit[]}
 */
function wrapping(text, expression, sig){
    const file = expression.getSourceFile();
    const { character } = ts.getLineAndCharacterOfPosition(file, expression.getStart());
    const lineStart = text.lastIndexOf('\n', expression.getStart()) + 1;
    const indent = /^ */.exec(text.slice(lineStart))?.[0] ?? '';
    const lead = 'signed(';
    const literal = literalText(sig, character + lead.length, indent).slice('sig: '.length);
    const body = expression.getText();
    const oneLine = !literal.includes('\n') && !body.includes('\n')
        && character + lead.length + literal.length + 2 + body.length + 1 <= WIDTH;
    return [{ start: expression.getStart(), end: expression.getEnd(),
        text: oneLine ? `${lead}${literal}, ${body})`
            : `${lead}\n${indent}    ${literal.replace(/\n/g, '\n    ')},\n${indent}    ${body})` }];
}

/**
 * A file's text with each signature the old readers found (`checkReturns`, the
 * ones the table of address arguments was written from) given to the spec it
 * is for: an object, as `sig`; any other value, as `signed(sig, value)`.
 *
 * @param {string} source
 * @param {string} [name]
 * @returns {{ text: string, report: Report }}
 */
export function signRecorded(source, name = 'file.js'){
    const crlf = source.includes('\r\n');
    const text = crlf ? source.replace(/\r\n/g, '\n') : source;
    /** @type {Report} */
    const report = { signed: 0, removed: 0, overrides: [], skipped: [] };
    const records = checkReturns(text, { exported: true })
        .filter(one=>one.params != null && one.params !== '...');
    if (records.length === 0)
    {
        return { text: source, report };
    }
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const byKey = specsByKey(file);
    /** @type {Edit[]} */
    const edits = [];
    /** @type {Set<ts.Node>} */
    const done = new Set();
    /** @type {Map<number, Set<string>>} comment (its first line) -> names its signatures gave */
    const consumed = new Map();
    let wrapped = false;
    for (const one of records)
    {
        const key = one.key ?? one.name;
        const sig = `${one.result} ${one.name}(${one.params})`;
        try
        {
            partsOf(sig);
        }
        catch {
            report.skipped.push(`${name}:${key}: not a signature: ${sig}`);
            continue;
        }
        // The first spec of that key at or after the comment.
        const here = (byKey.get(key) ?? []).filter(property=>
            ts.getLineAndCharacterOfPosition(file, property.getStart()).line + 1 >= one.line
            && !done.has(property));
        const property = here.sort((a, b)=>a.getStart() - b.getStart())[0];
        if (!property)
        {
            continue;
        }
        done.add(property);
        const { initializer } = property;
        if (ts.isObjectLiteralExpression(initializer))
        {
            if (initializer.properties.some(each=>keyOf(each.name ?? each) === 'sig'))
            {
                continue;
            }
            edits.push(...signing(text, initializer, sig, `${name}:${key}`, false, report));
        }
        else if (ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression)
            && initializer.expression.text === 'signed')
        {
            continue;
        }
        else
        {
            edits.push(...wrapping(text, property.initializer, sig));
            wrapped = true;
            report.signed++;
        }
        const set = consumed.get(one.line) ?? new Set();
        namesOf(one.name).forEach(each=>set.add(each));
        set.add(one.name);
        consumed.set(one.line, set);
    }
    // The signatures they came from, out of their comments.
    const lineStarts = [0];
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1))
    {
        lineStarts.push(at + 1);
    }
    for (const [line, names] of consumed)
    {
        const begin = text.indexOf('/**', lineStarts[line - 1]);
        const end = begin < 0 ? -1 : text.indexOf('*/', begin);
        if (begin < 0 || end < 0 || begin >= (lineStarts[line] ?? text.length))
        {
            continue;
        }
        const trimmed = withoutBlocks(text, begin, end,
            block=>block.names.some(each=>names.has(each)));
        if (trimmed)
        {
            edits.push(trimmed);
        }
    }
    let out = text;
    for (const edit of edits.sort((a, b)=>b.start - a.start || b.end - a.end))
    {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    if (wrapped)
    {
        out = withImport(out, name, 'signed');
    }
    return { text: crlf ? out.replace(/\n/g, '\r\n') : out, report };
}

/**
 * The edit that takes the signature blocks `wanted` picks out of the comment
 * at text[begin, end] (its `*` + `/` closing at `end`), or none where it has no such block. The
 * sentence a colon or dash set off after a signature stays, and the blank line
 * that set the signature apart goes; a comment left empty goes whole.
 *
 * @param {string} text @param {number} begin @param {number} end
 * @param {(block: ReturnType<typeof blocksOf>[number]) => boolean} wanted
 * @returns {Edit | null}
 */
function withoutBlocks(text, begin, end, wanted){
    const raw = text.slice(begin + 3, end).split('\n');
    if (raw.length > 1 && raw.at(-1)?.trim() === '')
    {
        raw.pop();
    }
    const lines = raw.map((each, at)=>(at === 0 ? each.trim() : each.replace(/^\s*\*? ?/, '')));
    const gone = blocksOf(lines).filter(wanted);
    if (gone.length === 0)
    {
        return null;
    }
    /** @type {string[]} */
    const kept = [];
    for (let at = 0; at < lines.length; at++)
    {
        const block = gone.find(each=>at >= each.first && at <= each.last);
        if (!block)
        {
            kept.push(lines[at]);
        }
        else if (at === block.last && block.said !== null)
        {
            kept.push(block.said);
        }
        else if (at === block.last && lines[at + 1]?.trim() === '')
        {
            // The blank line that set the signature apart goes with it.
            lines[at + 1] = '\u0000';
        }
    }
    const body = kept.filter(each=>each !== '\u0000');
    // A blank line first, or twice, or last, is not the comment's.
    const tidy = body.filter((each, at)=>!(each.trim() === '' && (at === 0
        || at === body.length - 1 || body[at - 1].trim() === '')));
    const lineStart = text.lastIndexOf('\n', begin) + 1;
    const pad = ' '.repeat(begin - lineStart);
    if (tidy.length === 0)
    {
        const lone = text.slice(lineStart, begin).trim() === '';
        return { start: lone ? lineStart : begin,
            end: lone ? text.indexOf('\n', end) + 1 : end + 2 + text.slice(end + 2).search(/\S/),
            text: '' };
    }
    return { start: begin, end: end + 2, text: tidy.length === 1
        ? `/** ${tidy[0].trim()} */`
        : `/**\n${tidy.map(each=>`${pad} * ${each}`.trimEnd()).join('\n')}\n${pad} */` };
}

/**
 * A file's text with the signature a comment gives over a helper's spread
 * (`...both('PathIsUNC', 4, body)`, which makes the A and the W) given to every
 * spec the helper makes: `...signedAll(sig, both(...))`.
 *
 * @param {string} source
 * @param {string} [name]
 * @returns {{ text: string, report: Report }}
 */
export function signSpreads(source, name = 'file.js'){
    const crlf = source.includes('\r\n');
    const text = crlf ? source.replace(/\r\n/g, '\n') : source;
    /** @type {Report} */
    const report = { signed: 0, removed: 0, overrides: [], skipped: [] };
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    /** @type {Edit[]} */
    const edits = [];
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isSpreadAssignment(node) && ts.isCallExpression(node.expression)
            && !(ts.isIdentifier(node.expression.expression)
                && /^signed(All)?$/.test(node.expression.expression.text)))
        {
            const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
            const comment = ranges.filter(one=>text.startsWith('/**', one.pos)).at(-1);
            if (comment && text.slice(comment.end, node.getStart()).trim() === '')
            {
                const raw = text.slice(comment.pos + 3, comment.end - 2).split('\n');
                if (raw.length > 1 && raw.at(-1)?.trim() === '')
                {
                    raw.pop();
                }
                const lines = raw.map((each, at)=>(at === 0 ? each.trim()
                    : each.replace(/^\s*\*? ?/, '')));
                const blocks = blocksOf(lines);
                // One signature, or the same one written for each spelling (the A and the W).
                const alike = blocks.length > 0 && blocks.every(block=>{
                    try
                    {
                        return JSON.stringify(declarationOf(block.sig))
                            === JSON.stringify(declarationOf(blocks[0].sig));
                    }
                    catch {
                        return false;
                    }
                });
                if (alike)
                {
                    try
                    {
                        partsOf(blocks[0].sig);
                        const { character } = ts.getLineAndCharacterOfPosition(file,
                            node.getStart());
                        const indent = ' '.repeat(character);
                        const literal = literalText(blocks[0].sig,
                            character + '...signedAll('.length,
                            indent).slice('sig: '.length);
                        const body = node.expression.getText();
                        const oneLine = !literal.includes('\n') && !body.includes('\n')
                            && character + '...signedAll('.length + literal.length + 2
                                + body.length + 2 <= WIDTH;
                        edits.push({ start: node.expression.getStart(), end: node.getEnd(),
                            text: oneLine ? `signedAll(${literal}, ${body})`
                                : `signedAll(\n${indent}    ${literal.replace(/\n/g, '\n    ')},\n${indent}    ${body})` });
                        const trimmed = withoutBlocks(text, comment.pos, comment.end - 2,
                            ()=>true);
                        if (trimmed)
                        {
                            edits.push(trimmed);
                        }
                        report.signed++;
                    }
                    catch {
                        report.skipped.push(
                            `${name}: a spread under a comment that is no signature`);
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    if (edits.length === 0)
    {
        return { text: source, report };
    }
    let out = text;
    for (const edit of edits.sort((a, b)=>b.start - a.start || b.end - a.end))
    {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    out = withImport(out, name, 'signedAll');
    return { text: crlf ? out.replace(/\n/g, '\r\n') : out, report };
}

/**
 * Objects the stages above leave as `{ ` and a line break, their properties at the column
 * the first one had: written as a block, four columns in from their line.
 *
 * @param {string} source
 * @param {string} [name]
 * @returns {string}
 */
export function tidyObjects(source, name = 'file.js'){
    const crlf = source.includes('\r\n');
    const text = crlf ? source.replace(/\r\n/g, '\n') : source;
    if (!/\{ \n/.test(text))
    {
        return source;
    }
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    /** @type {Edit[]} */
    const edits = [];
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isObjectLiteralExpression(node) && text.startsWith('{ \n', node.getStart()))
        {
            const start = node.getStart();
            const lineStart = text.lastIndexOf('\n', start) + 1;
            const lineIndent = /^ */.exec(text.slice(lineStart))?.[0].length ?? 0;
            const lines = text.slice(start, node.getEnd()).split('\n');
            const column = /^ */.exec(lines[1])?.[0].length ?? 0;
            const delta = column - (lineIndent + 4);
            // A template literal over lines would change its text.
            if (delta > 0 && !lines.some(line=>(line.match(/`/g) ?? []).length % 2 === 1))
            {
                const out = ['{', ...lines.slice(1).map(line=>((/^ */.exec(line)?.[0].length ?? 0)
                    >= delta ? line.slice(delta) : line))];
                const last = out[out.length - 1];
                if (last.trim() !== '}' && last.trimEnd().endsWith('}'))
                {
                    // The closing brace shares the last property's line.
                    const body = last.trimEnd().slice(0, -1).trimEnd();
                    out[out.length - 1] = body.endsWith(',') ? body : `${body},`;
                    out.push(`${' '.repeat(lineIndent)}}`);
                }
                else if (last.trim() === '}')
                {
                    out[out.length - 1] = `${' '.repeat(lineIndent)}}`;
                    const before = out[out.length - 2];
                    if (!before.trimEnd().endsWith(',') && !before.trimEnd().endsWith('{'))
                    {
                        out[out.length - 2] = `${before.trimEnd()},`;
                    }
                }
                edits.push({ start, end: node.getEnd(), text: out.join('\n') });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    // Only the outermost: an object inside one that is rewritten moves with it.
    let end = -1;
    let out = text;
    for (const edit of edits.sort((a, b)=>a.start - b.start).filter(each=>{
        const outer = each.start >= end;
        end = outer ? each.end : end;
        return outer;
    }).reverse())
    {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    return crlf ? out.replace(/\n/g, '\r\n') : out;
}

/**
 * The text with `name` imported from system/signature.js.
 *
 * @param {string} text @param {string} path  Under layers/. @param {string} name
 */
function withImport(text, path, name){
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    // layers/<path>: src/system is `depth + 1` levels up from the file's directory.
    const from = `${'../'.repeat(path.split('/').length)}system/signature.js`;
    const imports = file.statements.filter(ts.isImportDeclaration);
    const existing = imports.find(one=>/** @type {ts.StringLiteral} */ (one.moduleSpecifier)
        .text === from);
    const bindings = existing?.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
    {
        if (bindings.elements.some(one=>one.name.text === name))
        {
            return text;
        }
        const list = [...bindings.elements.map(one=>one.getText()), name].sort();
        return `${text.slice(0, bindings.getStart())}{ ${list.join(', ')} }`
            + `${text.slice(bindings.getEnd())}`;
    }
    const line = `import { ${name} } from '${from}';`;
    const last = imports.at(-1);
    return last ? `${text.slice(0, last.getEnd())}\n${line}${text.slice(last.getEnd())}`
        : `${line}\n${text}`;
}

/**
 * The value of an expression made of string literals joined by `+`, or null.
 *
 * @param {ts.Expression} node
 * @returns {string | null}
 */
export function stringOf(node){
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    {
        return node.text;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    {
        const left = stringOf(node.left);
        const right = stringOf(node.right);
        return left === null || right === null ? null : left + right;
    }
    return ts.isParenthesizedExpression(node) ? stringOf(node.expression) : null;
}

/**
 * The other spelling of a name a signature is written for: `CreateFileA`'s
 * `CreateFileW`, and a name without either's both.
 *
 * @param {string} name
 */
const spellings = name=>(/^\w{3,}[AW]$/.test(name)
    ? [name, `${name.slice(0, -1)}${name.endsWith('A') ? 'W' : 'A'}`]
    : [name, `${name}A`, `${name}W`]);

/**
 * What the table of address arguments says of each function, the signatures
 * of the sources that say the same given to the specs that have none: where a
 * spec has no `sig` and its key is in the table, the signature - written as a
 * `sig` anywhere, or as a comment - whose address places are the table's for
 * that name is the one it takes. Run once, to move a table written from
 * comments into the specs it was written for.
 *
 * @param {Map<string, string>} texts0  Text by path under layers/.
 * @param {Readonly<Record<string, readonly number[]>>} table
 * @returns {{ texts: Map<string, string>, report: Report }}
 */
export function signBorrowed(texts0, table){
    /** @type {Report} */
    const report = { signed: 0, removed: 0, overrides: [], skipped: [] };
    /** @type {Map<string, ts.SourceFile>} */
    const files = new Map();
    /** @type {Map<string, Set<string>>} */
    const candidates = new Map();
    /** @param {string} name @param {string} sig */
    const offer = (name, sig)=>{
        for (const each of spellings(name))
        {
            candidates.set(each, (candidates.get(each) ?? new Set()).add(sig));
        }
    };
    for (const [path, source] of texts0)
    {
        const text = source.replace(/\r\n/g, '\n');
        const file = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true,
            ts.ScriptKind.JS);
        files.set(path, file);
        /** @param {ts.Node} node */
        const visit = node=>{
            // `sig: '...'` of an object, `signed('...', value)` of any other.
            const written = ts.isPropertyAssignment(node) && keyOf(node.name) === 'sig'
                ? node.initializer
                : ts.isCallExpression(node) && ts.isIdentifier(node.expression)
                    && node.expression.text === 'signed' ? node.arguments[0] : undefined;
            const sig = written === undefined ? null : stringOf(written);
            if (sig !== null)
            {
                namesOf(partsOf(sig).name).forEach(each=>offer(each, sig));
            }
            ts.forEachChild(node, visit);
        };
        visit(file);
        for (const one of text.matchAll(/\/\*\*(?:(?!\*\/)[^])*\*\//g))
        {
            const raw = one[0].slice(3, -2).split('\n');
            const lines = raw.map((each, at)=>(at === 0 ? each.trim()
                : each.replace(/^\s*\*? ?/, '')));
            for (const block of blocksOf(lines))
            {
                try
                {
                    namesOf(partsOf(block.sig).name).forEach(each=>offer(each, block.sig));
                }
                catch {
                    // Not a signature after all: prose.
                }
            }
        }
    }
    /** @param {string} sig */
    const placesOf = sig=>pointersOf(partsOf(sig).params, { addresses: true }).join(',');
    /** @type {Map<string, string>} */
    const texts = new Map();
    for (const [path, file] of files)
    {
        const text = file.text;
        /** @type {Edit[]} */
        const edits = [];
        let wrapped = false;
        /** @type {Set<ts.Node>} */
        const done = new Set();
        /**
         * The place a name is bound to a spec - a key, a shorthand, `table.name =`, a
         * `['name', spec]` pair - and the spec: what an identifier names, the constant
         * of this file it is.
         *
         * @param {string} key @param {ts.Expression} target
         */
        const bind = (key, target)=>{
            let spec = target;
            if (ts.isIdentifier(target))
            {
                const declared = variableOf(file, target.text);
                if (!declared?.initializer)
                {
                    return;
                }
                spec = declared.initializer;
            }
            if (done.has(spec) || isSigned(spec))
            {
                return;
            }
            const object = ts.isObjectLiteralExpression(spec);
            if (object ? !isSpec(spec) : !(ts.isCallExpression(spec)
                || ts.isPropertyAccessExpression(spec) || ts.isIdentifier(spec)))
            {
                return;
            }
            const want = table[key].join(',');
            const sig = [...candidates.get(key) ?? []].find(each=>placesOf(each) === want);
            if (!sig)
            {
                report.skipped.push(`${path}:${key}: no signature gives ${want}`);
                return;
            }
            // A function exported under a name of its own: its own name in its signature.
            const { result, params } = partsOf(sig);
            const given = `${result} ${key}(${params})`;
            if (object)
            {
                const bytes = spec.properties.find(each=>ts.isPropertyAssignment(each)
                    && keyOf(each.name) === 'argBytes');
                const written = bytes && ts.isPropertyAssignment(bytes)
                    ? literalOf(bytes.initializer) : undefined;
                if (written !== undefined && written !== declarationOf(given).argBytes)
                {
                    report.skipped.push(`${path}:${key}: argBytes ${written}, `
                        + `its signature's ${declarationOf(given).argBytes}`);
                    return;
                }
                edits.push(...signing(text, spec, given, `${path}:${key}`, false, report));
            }
            else
            {
                edits.push(...wrapping(text, spec, given));
                wrapped = true;
                report.signed++;
            }
            done.add(spec);
        };
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isPropertyAssignment(node))
            {
                const key = keyOf(node.name);
                if (key !== undefined && Object.hasOwn(table, key))
                {
                    bind(key, node.initializer);
                }
            }
            else if (ts.isShorthandPropertyAssignment(node) && Object.hasOwn(table, node.name.text))
            {
                bind(node.name.text, node.name);
            }
            else if (ts.isBinaryExpression(node)
                && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
            {
                const left = node.left;
                const key = ts.isPropertyAccessExpression(left) ? left.name.text
                    : ts.isElementAccessExpression(left)
                        && ts.isStringLiteral(left.argumentExpression)
                        ? left.argumentExpression.text : undefined;
                if (key !== undefined && Object.hasOwn(table, key))
                {
                    bind(key, node.right);
                }
            }
            else if (ts.isArrayLiteralExpression(node) && node.elements.length === 2
                && ts.isStringLiteral(node.elements[0]) && Object.hasOwn(table,
                node.elements[0].text))
            {
                bind(node.elements[0].text, node.elements[1]);
            }
            ts.forEachChild(node, visit);
        };
        visit(file);
        let out = text;
        for (const edit of edits.sort((a, b)=>b.start - a.start || b.end - a.end))
        {
            out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
        }
        if (wrapped)
        {
            out = withImport(out, path, 'signed');
        }
        texts.set(path, out);
    }
    return { texts, report };
}

/**
 * The variable of the file that has this name, where it is declared.
 *
 * @param {ts.SourceFile} file @param {string} name
 * @returns {ts.VariableDeclaration | undefined}
 */
function variableOf(file, name){
    /** @type {ts.VariableDeclaration | undefined} */
    let found;
    /** @param {ts.Node} node */
    const visit = node=>{
        if (found === undefined && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
            && node.name.text === name && node.initializer)
        {
            found = node;
        }
        if (found === undefined)
        {
            ts.forEachChild(node, visit);
        }
    };
    visit(file);
    return found;
}

/**
 * Whether a value is a spec that has its signature already: an object with a
 * `sig`, or `signed(...)`.
 *
 * @param {ts.Expression} node
 */
const isSigned = node=>(ts.isObjectLiteralExpression(node)
    && node.properties.some(each=>keyOf(each.name ?? each) === 'sig'))
    || (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && node.expression.text === 'signed');

/** @param {string} dir @returns {string[]} */
function sources(dir){
    return readdirSync(dir).flatMap(name=>{
        const path = join(dir, name);
        if (statSync(path).isDirectory())
        {
            return sources(path);
        }
        return name.endsWith('.js') && !/\.(i?test|fixture|x86|x64)\.js$/.test(name) ? [path] : [];
    });
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const write = args.includes('--write');
    const tableAt = args.indexOf('--table');
    const paths = args.filter((one, at)=>!one.startsWith('--') && at !== tableAt + 1);
    /** @type {Report} */
    const total = { signed: 0, removed: 0, overrides: [], skipped: [] };
    /** @type {Map<string, string>} */
    const before = new Map();
    /** @type {Map<string, string>} */
    let texts = new Map();
    /** @param {Report} report */
    const count = report=>{
        total.signed += report.signed;
        total.removed += report.removed;
        total.overrides.push(...report.overrides);
        total.skipped.push(...report.skipped);
    };
    for (const path of paths.length > 0 ? paths : sources(LAYERS))
    {
        const label = relative(LAYERS, path).replace(/\\/g, '/');
        const text = readFileSync(path, 'utf8');
        before.set(label, text);
        const first = signSpecs(text, label);
        const second = signRecorded(first.text, label);
        const third = signSpreads(second.text, label);
        count(first.report);
        count(second.report);
        count(third.report);
        texts.set(label, tidyObjects(third.text, label).replace(/\r\n/g, '\n'));
    }
    if (tableAt >= 0)
    {
        const loaded = await import(pathToFileURL(resolve(args[tableAt + 1])).href);
        const table = loaded.POINTER_ARGUMENTS ?? loaded.default;
        const borrowed = signBorrowed(texts, table);
        count(borrowed.report);
        texts = borrowed.texts;
    }
    if (write)
    {
        for (const [label, text] of texts)
        {
            const was = /** @type {string} */ (before.get(label));
            const out = was.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text;
            if (out !== was)
            {
                writeFileSync(join(LAYERS, label), out);
            }
        }
    }
    console.log(`sign-specs: ${total.signed} specs signed, ${total.removed} fields removed,`
        + ` ${total.overrides.length} overrides stay, ${total.skipped.length} comments left`
        + `${write ? '' : ' (dry run: --write changes the files)'}`);
    for (const one of total.overrides)
    {
        console.log(`override ${one.spec} ${one.field}: ${one.written}`
            + ` (signature: ${one.derived})`);
    }
    for (const one of total.skipped)
    {
        console.log(`left ${one}`);
    }
}

/**
 * A signature as the string literal an existing `sig` or `signed(` holds, broken where a line
 * would pass the width.
 *
 * @param {string} sig @param {number} column  Where the literal starts.
 * @param {string} indent  Of the lines it continues on.
 */
export const literalTextOf = (sig, column, indent)=>literalText(sig, column - 5, indent)
    .slice('sig: '.length);
