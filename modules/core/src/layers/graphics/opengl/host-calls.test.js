/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls that answer nothing and still leave the guest for the host, each with its reason. One
 * made thousands of times a frame costs a crossing each and cuts the ring into as many runs
 * (glPrioritizeTextures did), so a function offered is in the ring or is said here.
 *
 * `HOST` is what the ring cannot hold or a frame does not make; `LATER` is what it could and does
 * not yet: a program that calls one of those often is the reason to move it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpengl, declarationOf } from './exports.js';
import { GL_COMMANDS } from './commands.js';
import { portOver } from '../../memory/pointers.fixture.js';

/** How many are `LATER`'s. */
const COULD = 757;

/** What answers through a pointer of the program's. */
const ANSWERS = /^gl(Get|Gen(?!erate)|Create|Readn?Pixels)/;

/** @type {[RegExp, string][]} */
const HOST = [
    [/^gl(Flush|Finish|WaitSync|MemoryBarrier(ByRegion)?|TextureBarrier)$/,
        'asks for what was recorded to be made: it ends the run by its meaning'],
    [/^gl(NewList|EndList|DeleteLists)$/, 'begins, ends or drops what the calls are kept in'],
    [/^glDelete/, 'lets go of names the block and the proofs hang on'],
    [new RegExp('^gl((Compile|Attach|Detach)(Shader|Object)|(Link|Validate)Program|Shader(Source'
        + '|Binary)|SpecializeShader|ProgramBinary|ProgramStringARB|ProgramParameteri'
        + '|ReleaseShaderCompiler|Bind(Attrib|FragData)Location|TransformFeedbackVaryings)'),
    'makes a program: text or lists of any length, as it loads'],
    [/^gl(ObjectLabel|ObjectPtrLabel|(Push|Pop)DebugGroup|DebugMessage)/,
        'for whoever debugs the program, who is told at once'],
    [/^gl(Compressed)?Tex(ture)?(Sub)?Image[123]D(ARB|Multisample)?$|^gl(DrawPixels|Bitmap)$/,
        'texels as the pixel store lays them: how many bytes, the context alone knows'],
    [/^glPolygonStipple$|^glPixelMap/, 'a table read through the pixel store\'s buffer or layout'],
    [/^gl(Tex|Texture|NamedBuffer|Buffer|(Named)?Renderbuffer)Storage|^glNamedBufferData$/,
        'makes a store, which may be refused for want of memory'],
    [/^glTex(ture)?(Buffer(Range)?(ARB|EXT)?|View)$/, 'makes a texture of another store'],
    [/^glCopy(TexImage|ImageSubData)|^glGenerate(Texture)?Mipmap/, 'makes levels anew'],
    [/^glMap[12][df]$/, 'control points as many as its orders and strides say'],
    [/^glFlushMapped/, 'takes in what the program wrote into a buffer mapped'],
    [/^glMultiDraw|^glCallLists$/, 'lists of any length that name others in the program\'s memory'],
    [/^glDraw.*Indirect/, 'a draw whose counts are read out of a buffer'],
];

/** @type {[RegExp, string][]} */
const LATER = [
    [new RegExp('^gl((BlendColor|BlendEquation|BlendFuncSeparate|CopyTexSubImage2D'
        + '|PolygonOffsetClamp)EXT|(UseProgramObject|Uniform([1-4][fi]|[124][fi]v|Matrix[24]fv))ARB'
        + '|DrawRangeElements)$'), 'the ring has the same call by its other name'],
    [/^glUniform([1-4]|Matrix)/, 'a uniform of threes, or of doubles or unsigned numbers'],
    [/^glProgramUniform/, 'names its program, where the ring\'s are of the one in use'],
    [/^gl(Uniform(BlockBinding|Subroutines)|ShaderStorageBlock|UseProgramStages|ActiveShader)/,
        'what a program\'s blocks and stages are given'],
    [/^gl(Vertex(P|[234])|Color(P|[34])|Normal(P|3)|TexCoord(P|[1-4])|MultiTexCoord|SecondaryColor(P|3))/,
        'a vertex\'s part given in numbers of another type or count'],
    [/^gl(FogCoord[df]|Index([dfis]|ub)|EdgeFlagv?$|Rect|VertexAttrib([1-4]|[ILP]\d)|ArrayElement)/,
        'a vertex\'s part, or a vertex, the ring has no record of'],
    [/^gl(Eval|MapGrid)/, 'the evaluators'],
    [/^gl((Load|Mult)(Transpose)?Matrix|Rotated|Scaled|Translated|DepthRangef|ClearDepthf)/,
        'a matrix or a range in doubles, floats or laid out by rows'],
    [/^gl(Fogi|Light(Model)?[fi]|TexEnviv|TexGen|Tex(ture)?Parameter|Program(Env|Local)Parameter4d)/,
        'a parameter given as integers, in doubles or as a list'],
    [/^gl(Color)?Material/, 'a material: made between draws, and inside glBegin'],
    [/^gl(Push|Pop)(Client)?Attrib$|^glCallList$/, 'changes at once much of what the block keeps'],
    [/^glPixel|^gl(Raster|Window)Pos|^glCopyPixels$/, 'where and how pixels are drawn and read'],
    [/^glAccum$|^glClearAccum$/, 'the accumulation buffer'],
    [new RegExp('^gl(ClampColor|ClipControl|ClipPlane|Hint|LineStipple|LogicOp|ListBase'
        + '|MinSampleShading|PatchParameter|PointParameter|PrimitiveRestartIndex|ProvokingVertex'
        + '|SampleCoverage|SampleMask)'), 'a word or a few of state'],
    [/^gl(BlendEquation|BlendFunc|ColorMask|Enable|Disable|Scissor|Viewport|DepthRange)\w*?(i|iARB|Indexed\w*|Arrayv)$/,
        'state of one draw buffer, viewport or unit by its number'],
    [/Pointer(EXT)?$|^gl(InterleavedArrays|(Lock|Unlock)ArraysEXT)$/,
        'an array the block keeps no word of'],
    [/^glVertexA(rray|ttrib)|^glVertexBinding|^glBindVertex|^gl(En|Dis)ableVertexArray/,
        'vertex arrays as objects, and their bindings'],
    [/^glDraw(Arrays|Elements|RangeElements)/, 'instances, or a base added to the indices'],
    [/^glDraw(Buffers|TransformFeedback)|^gl\w*(Framebuffer|Renderbuffer)/,
        'what is drawn into, and what was fed back'],
    [/^gl(Clear(Buffer|Tex|NamedBuffer)|Invalidate|Copy(Named)?(Buffer|Tex)|NamedBufferSubData)/,
        'a store or a level cleared, copied or let go, in whole or in part'],
    [/^glBind|^glSamplerParameter/, 'objects bound by index or many at once, and samplers'],
    [/Query|ConditionalRender|TransformFeedback|^glDispatch/, 'queries, feedback and compute'],
];

/** The functions offered that answer nothing and are not the ring's. */
const atHost = ()=>{
    const { implemented } = createOpengl(/** @type {any} */ ({
        guest: portOver(new Uint8Array(0x10000)) }));
    return [...new Set(implemented)].filter(name=>/^void gl/.test(declarationOf(name) ?? '')
        && !ANSWERS.test(name) && !Object.hasOwn(GL_COMMANDS.COMMANDS, name));
};

test('a function that answers nothing is the ring\'s, or says why it is the host\'s', ()=>{
    const names = atHost();
    assert.ok(names.length > 0, 'the functions offered were found');
    const reasons = [...HOST, ...LATER];
    const met = new Map(reasons.map(([, reason])=>[reason, 0]));
    /** @type {string[]} */
    const unsaid = [];
    for (const name of names)
    {
        const reason = reasons.find(([named])=>named.test(name))?.[1];
        if (reason === undefined)
        {
            unsaid.push(name);
            continue;
        }
        met.set(reason, /** @type {number} */ (met.get(reason)) + 1);
    }
    assert.deepEqual(unsaid, [], 'neither in the ring nor said here');
    assert.deepEqual([...met].filter(([, count])=>count === 0), [], 'a reason of no function');
});

test('the functions the ring could take and does not are no more than they were', ()=>{
    const could = atHost().filter(name=>!HOST.some(([named])=>named.test(name)));
    assert.equal(could.length, COULD, 'one the ring took is taken off; a new one is the ring\'s');
});
