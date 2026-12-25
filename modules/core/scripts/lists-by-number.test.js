/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { random } from './guest-code/equivalence.mjs';
import { listsByNumber } from './lists-by-number.mjs';

/** The handlers of a table written out. @param {string} code */
const made = code=>new Function(`return ${code}`)();

/** Each form a handler has in the tree, with an expression for its body and with a block. */
const FORMS = [
    'handler: ([a, , c])=>[a, c]',
    'handler: ([a, b = a + 1, c = 7])=>({ a, b, c })',
    'handler: ([a, ...rest], frame)=>[a, rest, frame]',
    'handler: ([])=>4',
    'handler: ([a], [b])=>a + b',
    'handler: async([a])=>{\n    a += 1;\n    return (n=>n + a)(2);\n}',
    'handler([a, b]){ return this.name + a + b; }',
    'handler: function([a]){ return [this.name, a]; }',
    'handler: ([a])=>({ handler: ([b])=>a - b }).handler([1])',
    'handler: args=>args.length',
    'handler: ([a, b] = [1, 2])=>[a, b]',
];
const LISTS = [[], [5], [5, undefined, 0x90000000], [1, 2, 3, 4]];

test('a handler answers the same with its arguments read by number', async()=>{
    for (const form of FORMS)
    {
        const code = `({ name: 'n', ${form} })`;
        const written = listsByNumber(code);
        assert.equal(written.split('\n').length, code.split('\n').length, 'its lines stay');
        const [before, after] = [made(code), made(written)];
        for (const list of LISTS)
        {
            assert.deepEqual(await after.handler(list, [9]), await before.handler(list, [9]), form);
        }
    }
});

test('a handler written apart and named in its table is read by number too', ()=>{
    for (const apart of ['const one = ([a, b])=>a - b;', 'function one([a, b]){ return a - b; }'])
    {
        const code = `(()=>{ ${apart} return { handler: one }; })()`;
        const written = listsByNumber(code);
        assert.ok(!written.includes('(['), written);
        assert.equal(made(written).handler([5, 3]), 2);
    }
});

/** Each other place a list is taken apart in, as a function's body over `x`. */
const PLACES = [
    'const [a, , c = 7] = x; return [a, c];',
    'let [a, b] = [x[1], x[0]]; a += 1; return [a, b];',
    'const [a, ...rest] = x, n = 3; return [a, rest, n];',
    'const [[a, b] = [8, 9], { length }] = [x, x]; return [a, b, length];',
    'const [a] = new Set(x), [b] = "text"; return [a, b];',
    'const [k, v] = new Map([[1, x]]).entries().next().value; return [k, v];',
    'let out = 0; for (const [k, v] of new Map([[1, 2], [3, 4]]))\n{\n    if (k === 9) continue;'
        + '\n    out += k * v;\n}\nreturn out;',
    'let out = 0; for (const [k, v = 1] of [[1], [3, 4]]) out += k * v; return out;',
    'let a = 1, b = 2; [a, b] = [b, a]; return [a, b];',
    'const y = [3, 1, 2]; let i = 0; [y[0], y[1]] = [y[1], y[0]]; [i, , y[2]] = y; return [y, i];',
    'return [[1, 2], [3, 4]].map(([a, b])=>a * b);',
    'return [new Set([5, 6])].map(([a, b])=>a * b);',
    'return ((a, [b, c], { d: [e] })=>[a, b, c, e])(1, x, { d: x });',
    'return (([a], b = a)=>[a, b])(x);',
    'function* g([a, b]){ yield a; yield b; } const n = [1, 2]; const w = g(n); n[0] = 9;'
        + ' return [...w];',
    'const f = async([a], n)=>{ n += a; return await n; }; return f([4], 1);',
    'return [[3, x]].map(([n, [p, q]])=>({ n, p, q }));',
    'class A { constructor([a]){ this.a = a; } set b([a]){ this.a = a; }'
        + ' static of([a]){ return new A([a + 1]); } }'
        + ' return A.of([1]).a;',
];

test('a list is taken apart alike by its numbers, wherever it is', async()=>{
    for (const place of PLACES)
    {
        const code = `const run = x=>{ ${place} };`;
        const written = listsByNumber(code);
        assert.equal(written.split('\n').length, code.split('\n').length, 'its lines stay');
        const [before, after] = [code, written].map(text=>new Function(`${text} return run;`)());
        for (const list of [[5, 6, 7], [undefined, 0x90000000]])
        {
            assert.deepEqual(await after(list), await before(list), `${place}\n${written}`);
        }
    }
});

/**
 * A pattern and what it is given, at random: holes, defaults, rests, patterns in it, and an
 * object's; and lists short, with holes, written out, or of what is no array. Each default and
 * each item notes that it was worked out, so that the order is compared too.
 *
 * @param {() => number} next
 */
function randomPlace(next){
    /** @type {string[]} */
    const names = [];
    let notes = 0;
    const noted = (/** @type {string} */ value)=>`note(${++notes}, ${value})`;
    const name = ()=>{
        names.push(`v${names.length}`);
        return /** @type {string} */ (names.at(-1));
    };
    const value = ()=>['1', 'undefined', 'null', '0x90000000', '"s"', '[7, 8]', '"\u{1f600}b"',
        '[, 5]'][next() % 8];
    /** @param {number} depth @returns {string} */
    const list = depth=>[()=>`[${Array.from({ length: next() % 5 }, ()=>(
        next() % 7 === 0 ? '' : noted(depth > 0 && next() % 2 ? list(depth - 1) : value())))
        .join(', ')}]`, ()=>`new Set([${value()}, 2])`, ()=>'new Map([[1, [2, 3]], [4, [5]]])',
    ()=>'"\u{1f600}xy"', ()=>'new Uint8Array([9, 8, 7])', ()=>'x'][next() % 9 % 6]();
    /** @param {number} depth @returns {string} */
    const pattern = depth=>{
        const items = Array.from({ length: next() % 4 }, ()=>{
            const kind = next() % 8;
            const one = kind === 0 ? '' : kind === 1 && depth > 0 ? `${pattern(depth - 1)} = [1, 2]`
                : kind === 2 ? `{ length: ${name()} } = "abc"` : name();
            return one !== '' && !one.includes('=') && next() % 3 === 0
                ? `${one} = ${noted(value())}` : one;
        });
        const rest = next() % 4 === 0 ? [`...${name()}`] : [];
        const open = items.at(-1) === '' && rest.length === 0 ? ',' : '';
        return `[${[...items, ...rest].join(', ')}${open}]`;
    };
    const taken = pattern(2);
    const answer = `[${names.join(', ')}]`;
    const given = list(2);
    return [`const ${taken} = ${given}; return ${answer};`,
        `let ${taken} = ${given}, last = ${noted('4')}; return [last, ...${answer}];`,
        `return ((${taken}, n = ${noted('3')})=>[n, ...${answer}])(${given});`,
        `return (function(${taken}){ return ${answer}; })(${given});`,
        `const out = [];`
            + ` for (const ${taken} of [${given}, x]) { out.push(${answer}); } return out;`,
        `const out = []; for (const ${taken} of [x, ${given}]) out.push(${answer}); return out;`,
        `let ${['q', ...names].join(', ')}; ${taken} = ${given}; return ${answer};`,
        `let p = 1, q = 2, r = [3, 4]; [${['p', 'q', 'r[0]'].slice(next() % 3).join(', ')}] = ${
            ['[q, p, r[1]]', '[r[1], q, p]', given][next() % 3]}; return [p, q, r];`][next() % 8];
}

test('at random too, and in the same order', ()=>{
    /** What a place answers or throws, and what it noted. @param {string} code */
    const outcome = code=>{
        /** @type {number[]} */
        const notes = [];
        const note = (/** @type {number} */ id, /** @type {any} */ value)=>{
            notes.push(id);
            return value;
        };
        const run = new Function('x', 'note', code);
        return [[1, [2, 3], 'ab'], []].map(x=>{
            try
            {
                return { answer: run(x, note), notes: notes.splice(0) };
            }
            catch (e){
                return { threw: /** @type {Error} */ (e).constructor.name, notes: notes.splice(0) };
            }
        });
    };
    const next = random(17);
    let changed = 0;
    let threw = 0;
    for (let round = 0; round < 6000; round++)
    {
        const code = randomPlace(next);
        const written = listsByNumber(`(function(x, note){ ${code} })`);
        changed += written.includes('$list') ? 1 : 0;
        const before = outcome(code);
        threw += before.some(one=>'threw' in one) ? 1 : 0;
        assert.deepEqual(outcome(`return ${written}(x, note);`), before, `${code}\n${written}`);
    }
    assert.ok(changed > 4000 && threw < 3000, `${changed} written anew, ${threw} throw`);
});

test('a handler is asked nothing of its list, another function whether it is an array', ()=>{
    const written = listsByNumber('({ handler: ([a])=>a, map: list.map(([k, v])=>k + v) })');
    assert.equal(written.split('isArray').length, 2, written);
});

test('no list of the tree is taken apart by an iterator in a bundle', ()=>{
    const root = fileURLToPath(new URL('../src/', import.meta.url));
    let lists = 0;
    /** @type {string[]} */
    const left = [];
    for (const file of globSync('**/*.js', { cwd: root }).filter(name=>!/test|fixture/.test(name)))
    {
        const code = readFileSync(root + file, 'utf8');
        const written = listsByNumber(code, file);
        if (written === code)
        {
            continue;
        }
        lists += new Set(written.match(/\$list\d+/g)).size;
        assert.equal(written.split('\n').length, code.split('\n').length, file);
        const source = ts.createSourceFile(file, written, ts.ScriptTarget.Latest, true);
        assert.deepEqual(/** @type {any} */ (source).parseDiagnostics.map(
            (/** @type {ts.Diagnostic} */ one)=>one.messageText), [], file);
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isArrayBindingPattern(node))
            {
                left.push(file);
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    assert.ok(lists > 5000, `${lists} taken apart`);
    // Inside an object's pattern, or a generator's own: named here, so that a new one is seen.
    assert.deepEqual(left.sort(), ['layers/win32/kernel32/seh64.js', 'layers/win32/msvcrt/eh.js', 'layers/win32/msvcrt/seh.js',
        ...new Array(4).fill('layers/win32/vbscript/builtins.js')]);
});
