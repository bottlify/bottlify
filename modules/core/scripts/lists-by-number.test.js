/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { random } from './guest-code/equivalence.mjs';
import { listsByNumber, walkOf } from './lists-by-number.mjs';
import { allocationPerCall } from '../../../tools/fixtures/allocation.mjs';

/** What a body answers, a thrown error by its kind; what it did on the way under `log`. */
const said = (/** @type {string} */ body)=>{
    /** @type {any[]} */
    const log = [];
    try
    {
        return { log, answer: new Function('log', body)(log) };
    }
    catch (e){
        return { log, threw: /** @type {Error} */ (e).constructor.name };
    }
};

/** Each form there is of a list taken apart or gone through, and what is no array in its place. */
const BODIES = [
    // Parameters.
    'return (([a, , c])=>[a, c])([1, 2, 3, 4]);',
    'return (([a, b = a + 1, c = 7])=>({ a, b, c }))([5, undefined, null]);',
    'return (([a, ...rest], frame)=>[a, rest, frame])([1, 2, 3], 9);',
    'return (([])=>4)([1]);',
    'return (([a], [b])=>a + b)([1], [2]);',
    'return (([a, b] = [1, 2])=>[a, b])();',
    'return (([a] = [1], [b])=>[a, b])(undefined, [2]);',
    'return (([a], b = a)=>[a, b])([1]);',
    'return (([a], b, c = 0, d = false)=>[a, b, c, d])([1], 2);',
    'return (([[a, b], { c, d: [e] }])=>[a, b, c, e])([[1, 2], { c: 3, d: [4] }]);',
    'return [...new Map([[1, 2], [3, 4]])].map(([k, v])=>k * v);',
    'return (([a, b])=>[a, b])(new Set([3, 4]));',
    'return (([a, b])=>[a, b])("\u{1f600}x");',
    'return (([a, b])=>[a, b])(new Float32Array([0.5, 2]));',
    'return (([a])=>a)(undefined);',
    'return (([a])=>a)(7);',
    'return (([a])=>{ a += 1; return (n=>n + a)(2); })([5]);',
    'return { name: "n", handler([a, b]){ return this.name + a + b; } }.handler([1, 2]);',
    'return { name: "n", handler: function([a]){ return [this.name, a]; } }.handler([1]);',
    'const one = ([a, b])=>a - b; return { handler: one }.handler([5, 3]);',
    'return { handler: ([a])=>({ handler: ([b])=>a - b }).handler([1]) }.handler([4]);',
    'function *g([a]){ yield a; } const l = [1]; const i = g(l); l[0] = 2; return i.next().value;',
    // Declarations.
    'const [a, b] = [log.push(1), log.push(2)]; return [a, b];',
    'const [a] = [log.push(1), log.push(2)]; return a;',
    'const [a, b = 3] = [1]; return [a, b];',
    'let [a, , b] = [1, 2, 3]; a++; return [a, b];',
    'const [a, b] = ([1, 2]), [c] = new Set([a + b]); return [a, b, c];',
    'const [[a], [b]] = [[1], [2]]; return [a, b];',
    'const [a, ...b] = new Map([[1, 2], [3, 4]]).values(); return [a, b];',
    'const [f] = [x=>[x].map(([y])=>y)]; return f([4]);',
    'for (let [i, n] = [0, 3]; i < n; i++) log.push(i);',
    // Assignments.
    'let a = 1, b = 2; [a, b] = [b, a]; return [a, b];',
    'let a = 1, b = 2; [a, b] = [b, a + b], log.push(a); return [a, b];',
    'const o = { x: 1, y: [2, 3] }; [o.x, o.y[1]] = [o.y[1], o.x]; return o;',
    'let i = 0; const l = [5, 6]; [i, l[i]] = [1, 9]; return [i, l];',
    'let a, b; [a, , b] = new Set([1, 2, 3]); return [a, b];',
    'let a, b; [a = 4, b] = [undefined, 2]; return [a, b];',
    'let a; if (log) [a] = [log.push(1), log.push(2)]; else a = 3; return a;',
    'let a = [1]; a = [[a[0]] = [7]]; return a;',
    // Loops.
    'for (const x of [1, 2, 3]) log.push(x);',
    'for (const x of []) log.push(x); return 1;',
    'const o = { a: 1 }; for (const x of "a" in o ? [1] : [2]) log.push(x);',
    'const l = [1, 2]; for (const x of l){ if (l.length < 5) l.push(x + 2); log.push(x); }',
    'const l = [1, 2, 3]; for (const x of l){ l.pop(); log.push(x); }',
    'for (const x of [, 1]) log.push(x);',
    'for (const [k, { v }] of new Map([[1, { v: 2 }], [3, { v: 4 }]])) log.push(k, v);',
    'const m = new Map([[1, [2]], [3, [4]]]);'
        + ' for (const [k, [v]] of m.entries()) log.push(k, v);'
        + ' for (const [v] of m.values()) log.push(v); for (const k of m.keys()) log.push(k);',
    'for (const [k, v] of Object.entries({ a: 1, b: 2 })) log.push(k, v);',
    'const s = new Set([1, 2]); for (const x of s){ if (x < 6) s.add(x + 2); log.push(x); }',
    'for (const c of "a\u{1f600}b") log.push(c);',
    'for (const x of new Uint8Array([7, 8])) log.push(x);',
    'function *g(){ yield 1; log.push("on"); yield 2; } for (const x of g()) log.push(x);',
    'function *g(){ yield 1; log.push("on"); yield 2; } for (const x of g()){ return x; }',
    'const f = []; for (const x of [1, 2, 3]) f.push(()=>x); return f.map(one=>one());',
    'const f = []; for (let x of [1, 2]){ x *= 2; f.push(()=>x); } return f.map(one=>one());',
    'out: for (const x of [1, 2, 3]){ for (const y of [1, 2, 3]){ if (y === 2) continue out;'
        + ' if (x === 3) break out; log.push([x, y]); } }',
    'for (const x of [1, 2, 3]){ if (x === 2) continue; log.push(x); } return 0;',
    'for (const x of [1, 2, 3]) if (x === 2) return x; else log.push(x);',
    'for (const x of 5) log.push(x);',
    'for (const x of null) log.push(x);',
    'for (const x of [1, 2]) for (const x of [3, 4]) log.push(x);',
    'let x; for (x of [1, 2]) log.push(x); return x;',
    'for (const { a, b: [c] } of [{ a: 1, b: [2] }]) log.push(a, c);',
    'const o = { of: [1] }; return o.of /* of [ */;',
];

test('a list read by number answers and does what it did', ()=>{
    for (const body of BODIES)
    {
        const code = body.replaceAll('; ', ';\n').replace('([a, , c])', '([a,\n , c])');
        const written = listsByNumber(code);
        assert.equal(written.split('\n').length, code.split('\n').length,
            `its lines stay: ${body}`);
        assert.deepEqual(said(written), said(code), `${body}\n${written}`);
    }
});

test('one read later is what it was as the call was made, awaited or not', async()=>{
    const code = `return (async()=>{
        for (const [a, b] of [[1, 2], [3, 4]]) { await null; log.push(a + b); }
        const [x, y] = await Promise.all([1, Promise.resolve(2)]);
        for await (const z of [Promise.resolve(5)]) log.push(z);
        return (async([p])=>p + x + y)([10]);
    })();`;
    /** @type {any[]} */
    const [was, now] = [[], []];
    assert.equal(await new Function('log', listsByNumber(code))(now),
        await new Function('log', code)(was));
    assert.deepEqual(now, was);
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
    ()=>'"\u{1f600}xy"', ()=>'new Uint8Array([9, 8, 7])', ()=>'x',
    ()=>'new Map([[[1, 2], [3]], [[4], "ef"]]).entries()', ()=>'new Set([[1], [2, 3]]).values()',
    ()=>'Object.entries({ a: 1, b: [2] })'][next() % 12 % 9]();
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
        `const out = []; for (const v of ${given}) { if (${noted('v')} === 2) continue;`
            + ' if (v === null) break; out.push(v); } return out;',
        `const out = [], l = [...${given}]; for (let v of l) { out.push(v); v = 1;`
            + ' if (out.length < 9) l.push(out.length); else l.length = 0; } return out;',
        `const out = []; for (const a of ${given}) for (const ${pattern(1)} of [a, x, "cd"])`
            + ' out.push(a); return out;',
        `let p = 1, q = 2, r = [3, 4]; [${['p', 'q', 'r[0]'].slice(next() % 3).join(', ')}] = ${
            ['[q, p, r[1]]', '[r[1], q, p]', given][next() % 3]}; return [p, q, r];`][next() % 11];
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
        const written = listsByNumber(code);
        changed += written === code ? 0 : 1;
        const before = outcome(code);
        threw += before.some(one=>'threw' in one) ? 1 : 0;
        assert.deepEqual(outcome(written), before, `${code}\n${written}`);
    }
    assert.ok(changed > 4000 && threw < 3000, `${changed} written anew, ${threw} throw`);
});

test('it makes nothing where the iterator made an object an element', ()=>{
    const work = `const list = [1, 2, 3, 4, 5]; let sum = 0;
        const three = ([a, b, c])=>{ sum += a + b + c; };
        const all = ()=>{ for (const one of list) sum += one; };
        const pair = (x, y)=>{ const [a, b] = [y, x]; sum += a - b; };
        return n=>{ for (let i = 0; i < n; i++) { three(list); all(); pair(i & 7, 1); } };`;
    // Not compiled, as a program's load is for the most part; one number to a call is the least
    // there is to see, and an object is five times that.
    const measure = `const v8 = require('node:v8');
        const each = code=>{ const run = new Function(code)(); run(100); gc(); gc();
            const before = v8.getHeapStatistics().used_heap_size; run(20000);
            return (v8.getHeapStatistics().used_heap_size - before) / 20000; };
        console.log(JSON.stringify(${JSON.stringify([work, listsByNumber(work)])}.map(each)));`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--expose-gc', '--no-opt',
        '--no-maglev', '--min-semi-space-size=64', '--max-semi-space-size=64', '-e', measure],
    { encoding: 'utf8' });
    assert.notEqual(stdout, '', stderr);
    const [was, now] = JSON.parse(stdout);
    assert.ok(was > 500, `${was} bytes a call before`);
    assert.ok(now < 8, `${now} bytes a call`);
});

test('a loop through a Map makes nothing once compiled, as in the source', async()=>{
    const map = new Map(Array.from({ length: 8 }, (_, i)=>[i, { i }]));
    const code = 'let sum = 0; for (const one of map.values()) sum += one.i;'
        + ' for (const one of set) sum += one; return sum;';
    const run = new Function('map', 'set', listsByNumber(code));
    // Each loop of a bundle goes through its own kind of thing.
    const others = new Function('map', 'set', listsByNumber(code.replaceAll('one', 'two')));
    for (let i = 0; i < 2000; i++)
    {
        others({ values: ()=>[{ i: 1 }] }, [1, 2]);
    }
    const set = new Set([1, 2, 3]);
    const { heap } = await allocationPerCall(()=>void run(map, set));
    assert.ok(heap < 8, `${heap} bytes`);
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** @type {Record<string, string[]>} */
const walked = JSON.parse(readFileSync(new URL('./walked-loops.json', import.meta.url), 'utf8'));
const SOURCES = globSync('{core,cork}/src/**/*.js', { cwd: ROOT })
    .filter(name=>!/test|fixture/.test(name));

/** @param {ts.Node} node @param {(node: ts.Node) => boolean} is @returns {boolean} */
const holds = (node, is)=>is(node)
    || (ts.forEachChild(node, child=>holds(child, is) || undefined) ?? false);

test('no list of the tree goes by an iterator in a bundle, and all of it still parses', ()=>{
    let lists = 0;
    for (const file of SOURCES)
    {
        const code = readFileSync(ROOT + file, 'utf8');
        const written = listsByNumber(code, file);
        if (written === code)
        {
            continue;
        }
        lists++;
        assert.equal(written.split('\n').length, code.split('\n').length, file);
        const { diagnostics } = ts.transpileModule(written, { reportDiagnostics: true,
            compilerOptions: { target: ts.ScriptTarget.Latest, allowJs: true } });
        assert.deepEqual(diagnostics?.map(one=>one.messageText), [], file);
        const left = holds(ts.createSourceFile(file, written, ts.ScriptTarget.Latest, true), node=>
            ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)
                && node.initializer !== undefined
            || ts.isForOfStatement(node) && !node.awaitModifier
                && walkOf(node.expression) === null
                && !walked[file]?.includes(node.expression.getText())
                && ts.isVariableDeclarationList(node.initializer));
        assert.ok(!left, file);
    }
    assert.ok(lists > 500, `${lists} files`);
});

test('no loop goes through a generator that ends something when it is left early', ()=>{
    for (const file of SOURCES)
    {
        const source = ts.createSourceFile(file, readFileSync(ROOT + file, 'utf8'),
            ts.ScriptTarget.Latest, true);
        /** @type {Set<string>} */
        const ending = new Set();
        /** @type {string[]} */
        const looped = [];
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isFunctionLike(node)
                && /** @type {ts.FunctionLikeDeclaration} */ (node).asteriskToken
                && holds(node, one=>ts.isTryStatement(one) && one.finallyBlock !== undefined))
            {
                const { name } = node;
                ending.add(name?.getText(source) ?? (ts.isVariableDeclaration(node.parent)
                    ? node.parent.name.getText(source) : ''));
            }
            if (ts.isForOfStatement(node) && ts.isCallExpression(node.expression))
            {
                const { expression } = node.expression;
                looped.push(ts.isPropertyAccessExpression(expression) ? expression.name.text
                    : expression.getText(source));
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
        assert.deepEqual(looped.filter(name=>ending.has(name)), [], file);
    }
});
