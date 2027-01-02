/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shading language in Rust held to the one in JavaScript (`gate.fixture.js`): every shader
 * the OpenGL tests compile (`corpus.json.gz`), seeded random ones, and ones spoilt by a word or
 * two. What is compared is what each says: taken or refused, the log letter for letter, the
 * active attributes, uniforms and blocks with their places, and the text of the WGSL.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { languageDigest } from '../../../../../scripts/build-shader-language.mjs';
import { RUST_OUT, rustCatalog } from '../../../../../../../tools/generators/glsl-functions.mjs';
import { GLSL_CATALOG } from '../../opengl/glsl-catalog.js';
import { STAGES, compiledInJavaScript, linkedInJavaScript, plain, rustLanguage, structuresDiffer,
    withoutTwins,
} from './gate.fixture.js';
import { randomOf, randomProgram, randomStages, spoilt } from './random.fixture.js';

const here = (/** @type {string} */ name)=>readFileSync(new URL(name, import.meta.url));
/** @typedef {import('./gate.fixture.js').Source} Source */
/** @type {Source[]} */
const CORPUS = JSON.parse(gunzipSync(here('corpus.json.gz')).toString())
    .map((/** @type {any} */ [stage, sources])=>({ stage, sources }));

/** @type {Awaited<ReturnType<typeof rustLanguage>>} */
let rust;
before(async()=>{
    rust = await rustLanguage(here('gate.wasm'));
});

const OTHERWISE = new RegExp(['not supported in the core profile', 'extension is not supported',
    '\'(texture|shadow)(1D|2D|3D|Cube)\\w*\' : no matching',
    '\'gl_Frag(Color|Data)\' : undeclared'].join('|'));

/** @param {Source} source */
function assertCompiled(source){
    const expected = compiledInJavaScript(source);
    // What 1.30 deprecated the JavaScript took from the core profile with 1.50, not with 4.20; and
    // it knows none of the extensions that name those lookups.
    if (OTHERWISE.test(expected.log))
    {
        rust.compile(source);
        assert.equal(rust.left(), 0, 'its memory comes back');
        return expected.ok;
    }
    assert.deepEqual(rust.compile(source), expected, `${source.stage}\n${source.sources.join('')}`);
    assert.equal(rust.left(), 0, 'its memory comes back');
    return expected.ok;
}

/** @param {readonly Source[]} shaders @param {import('./gate.fixture.js').Asked} [asked] */
function assertLinked(shaders, asked){
    const expected = linkedInJavaScript(shaders, asked);
    // The JavaScript writes a comparison of a cube array against nothing (`t1.undefined`).
    if (expected.text.includes('.undefined'))
    {
        return expected.ok;
    }
    const answer = rust.link(shaders, asked);
    // It takes two structures of one name for one type, and reads the one's values as the other's.
    if (!answer.ok && structuresDiffer(shaders.map(one=>one.sources.join('')))
        && /has a different type in the two shaders|has type (\w+)\S* in the \w+ shader and \1/
            .test(answer.text))
    {
        return false;
    }
    const text = shaders.map(one=>one.sources.join('')).join('\n~~~\n');
    for (const stage of answer.text.split(/^== /m))
    {
        const names = [...stage.matchAll(/^struct (\w+)/gm)].map(([, name])=>name);
        assert.equal(new Set(names).size, names.length, `a name for two structures\n${text}`);
    }
    const reference = withoutTwins(expected.text);
    if (reference === null)
    {
        assert.equal(answer.ok, true, answer.text);
        return true;
    }
    assert.equal(answer.ok, expected.ok, `${answer.text}\n${text}`);
    assert.equal(plain(answer.text), plain(reference), text);
    return expected.ok;
}

test('the module the gate asks is of these sources, and its functions are the catalogue\'s', ()=>{
    assert.equal(JSON.parse(here('gate.json').toString()).digest, languageDigest(),
        'run modules/core/scripts/build-shader-language.mjs');
    assert.equal(readFileSync(RUST_OUT, 'utf8'), rustCatalog(GLSL_CATALOG));
});

test('every shader of the tests is taken or refused alike, with the same log', ()=>{
    const taken = CORPUS.filter(assertCompiled).length;
    assert.ok(taken > 300 && CORPUS.length - taken > 150, `${taken} of ${CORPUS.length}`);
});

test('every shader of the tests links alone alike, and with every eighth of the other stage', ()=>{
    const good = CORPUS.filter(one=>compiledInJavaScript(one).ok);
    const [vertex, fragment, compute] = ['vertex', 'fragment', 'compute'].map(stage=>
        good.filter(one=>one.stage === stage));
    for (const one of [...vertex, ...fragment])
    {
        assertLinked([one]);
    }
    assert.ok(compute.filter(one=>assertLinked([one])).length > 10);
    assertLinked([compute[0], vertex[0]]);
    const random = randomOf(1);
    let linked = 0;
    for (const v of vertex)
    {
        for (const f of fragment)
        {
            if (random(8) === 0)
            {
                linked += Number(assertLinked([v, f], { flat: !random(2), twoSide: !random(2) }));
            }
        }
    }
    assert.ok(linked > 1000, String(linked));
});

test('a block no stage reads is active after those one does, unless it is packed', ()=>{
    const head = '#version 430\n';
    const idle = `layout(std140) uniform Idle { vec4 a; float b[3]; } idle;
        uniform Shared { vec2 s; };
        layout(packed) uniform Packed { vec4 p; };
        layout(std140) uniform Large { vec4 l[2000]; };
        layout(std430, binding = 3) buffer Kept { uint k[]; };
        uniform Several { vec4 v; } of[2];`;
    const vertex = { stage: /** @type {const} */ ('vertex'), sources: [`${head}${idle}
        layout(std140) uniform Read { vec4 r; }; void main() { gl_Position = r; }`] };
    const fragment = { stage: /** @type {const} */ ('fragment'), sources: [`${head}${idle}
        out vec4 c; void main() { c = idle.a; }`] };
    for (const shaders of [[vertex], [fragment], [vertex, fragment]])
    {
        assert.ok(assertLinked(shaders));
    }
    const { text } = linkedInJavaScript([vertex, fragment]);
    for (const name of ['Idle', 'Shared', 'Kept', 'Several[1]', 'Read'])
    {
        assert.ok(text.includes(name), name);
    }
    assert.doesNotMatch(text, /Packed|Large/);
});

test('the stages between link alike, and with the other stages of the tests', ()=>{
    const good = CORPUS.filter(one=>compiledInJavaScript(one).ok);
    const of = (/** @type {string} */ stage)=>good.filter(one=>one.stage === stage);
    const [vertex, control, evaluation, geometry, fragment] = STAGES.map(of);
    const random = randomOf(5);
    const one = (/** @type {Source[]} */ all)=>all[random(all.length)];
    const some = (/** @type {Source[]} */ all, /** @type {number} */ n)=>(random(n) ? [one(all)]
        : random(2) ? [] : [one(all), one(all)]);
    const linked = { geometry: 0, evaluation: 0, both: 0 };
    for (let k = 0; k < 6000; k++)
    {
        const [patch, solid] = [random(3) > 0, random(3) > 0];
        const shaders = [...some(vertex, 20), ...patch ? some(control, 4) : [],
            ...patch ? some(evaluation, 20) : [], ...solid ? some(geometry, 20) : [],
            ...some(fragment, 9)];
        if (assertLinked(shaders, { feedback: random(4) ? [] : ['gl_Position'] }))
        {
            linked[patch && solid ? 'both' : patch ? 'evaluation' : 'geometry']++;
        }
    }
    for (const all of [control, evaluation, geometry])
    {
        all.forEach(shader=>assertLinked([shader]));
    }
    assert.ok(linked.geometry > 300 && linked.both > 0, JSON.stringify(linked));
});

test('random programs of every stage between link alike', ()=>{
    /** @type {Record<string, number>} */
    const linked = {};
    for (let seed = 1; seed <= 4000; seed++)
    {
        const shaders = randomStages(seed);
        const random = randomOf(seed);
        const stages = shaders.slice(1, -1).map(one=>one.stage).join(' ');
        linked[stages] = (linked[stages] ?? 0) + Number(assertLinked(shaders, {
            feedback: random(3) ? [] : ['gl_Position', 'shown', 'made'].filter(()=>random(2)) }));
    }
    assert.equal(Object.values(linked).filter(n=>n > 150).length, 5, JSON.stringify(linked));
});

test('blocks of one name passed in and out of a stage are two structures', ()=>{
    const shaders = (/** @type {string} */ more)=>/** @type {Source[]} */ ([
        { stage: 'vertex', sources: [`#version 150 compatibility
            out Data { vec3 normal; } made; void main() { made.normal = gl_Normal; }`] },
        { stage: 'geometry', sources: [`#version 150
            layout(triangles) in; layout(triangle_strip, max_vertices = 3) out;
            in Data { vec3 normal; } given[]; out Data { vec3 normal; ${more} } made;
            void main() { made.normal = given[0].normal; EmitVertex(); }`] },
        { stage: 'fragment', sources: [`#version 150
            in Data { vec3 normal; ${more} } given; out vec4 colour;
            void main() { colour = vec4(given.normal, 1.0); }`] }]);
    assert.ok(assertLinked(shaders('')) && assertLinked(shaders('vec3 edge;')));
    const { text } = rust.link(shaders('vec3 edge;'));
    assert.match(text, /var<private> yg_given: array<ys_Data, 3>;/);
    assert.match(text, /struct ys1_Data \{\n {4}m_normal: vec3f,\n {4}m_edge: vec3f,/);
    assert.match(text, /var<private> yg_made: ys1_Data;/);
});

test('random programs are the same programs', ()=>{
    let linked = 0;
    for (let seed = 1; seed <= 600; seed++)
    {
        const { vertex, fragment } = randomProgram(seed);
        const random = randomOf(seed);
        /** @type {Source[]} */
        const shaders = [{ stage: 'vertex', sources: [vertex] },
            { stage: 'fragment', sources: [fragment] }];
        shaders.forEach(assertCompiled);
        linked += Number(assertLinked(shaders, {
            attributes: random(2) ? [['corner', random(16)], ['position', random(16)]] : [],
            outputs: random(3) ? [] : [['colour', random(5), random(2)]],
            feedback: random(3) ? [] : ['gl_Position', 'gl_SkipComponents2', 'y0', 'gl_NextBuffer',
                'y1', 'y0[1]'].filter(()=>random(2)),
            separate: !random(4), flat: !random(2), twoSide: !random(2) }));
    }
    assert.ok(linked > 400, String(linked));
});

test('shaders spoilt by a word or two are taken or refused alike', ()=>{
    const random = randomOf(77);
    const words = [...new Set(CORPUS.flatMap(one=>
        one.sources.join('').match(/[A-Za-z_]\w*|\d+\.?\d*|[^\s\w]+/g) ?? []))];
    let taken = 0;
    for (let k = 0; k < 12000; k++)
    {
        const { stage, sources } = CORPUS[random(CORPUS.length)];
        taken += Number(assertCompiled({ stage: random(6) ? stage : STAGES[random(6)],
            sources: [spoilt(sources.join(''), words, random)] }));
    }
    assert.ok(taken > 300, String(taken));
});

test('a shader nested past what the stack holds is refused, and nothing is broken by it', ()=>{
    const deep = (/** @type {string} */ open, /** @type {string} */ close, n = 100000)=>
        `void main() { float x = ${open.repeat(n)}1.0${close.repeat(n)}; gl_FragColor = vec4(x); }`;
    for (const source of [deep('(', ')'), deep('-', ''), deep('1.0 + ', ''), deep('sin(', ')'),
        `void main() { ${'{'.repeat(100000)}${'}'.repeat(100000)} }`,
        `void main() { ${'if (true) ; else '.repeat(100000)}; }`,
        `#if ${'('.repeat(100000)}1${')'.repeat(100000)}\n#endif\nvoid main() {}`,
        `#define f(x) x\n${'f('.repeat(100000)}1${')'.repeat(100000)}\nvoid main() {}`,
        `${Array.from({ length: 40 }, (_, k)=>`#define m${k + 1} m${k} m${k}`).join('\n')}\nm40`,
        `float ${'a['.repeat(100000)}1${']'.repeat(100000)};`])
    {
        const { ok, log } = rust.compile({ stage: 'fragment', sources: [source] });
        assert.equal(ok, false);
        assert.match(log, /deeply|malformed/);
    }
    // Near the most it takes, each level of it written: in the stack the renderer gives.
    for (const source of [deep('(', ')', 120), deep('sin(', ')', 120), deep('1.0 + ', '', 190),
        `void main() { ${'for (int i = 0; i < 3; i++) { '.repeat(95)}${'}'.repeat(95)} }`])
    {
        assertLinked([{ stage: 'fragment', sources: [source] }]);
    }
});

test('all the memory comes back once the shaders are let go of', ()=>{
    assert.equal(rust.left(), 0);
});
