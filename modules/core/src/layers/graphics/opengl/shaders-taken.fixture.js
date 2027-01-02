/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shaders as programs write them, each of a turn of its own that a driver of Windows takes: every
 * version, OpenGL ES's that 4.1 to 4.5 take beside them, both line endings, what 1.30 deprecated
 * and 4.20 took away, the extensions drivers have had for years. Then what the specification
 * refuses, and why.
 */

/** A fragment shader, and the vertex shader before it where that is no plain one.
 * @type {[string, string, string?][]} */
export const TAKEN = [
    ['version 100', '#version 100\n'
        + 'precision mediump float; varying vec2 uv; void main(){ gl_FragColor = '
        + 'vec4(uv,0.,1.); }',
    '#version 100\n'
        + 'attribute vec4 p; varying vec2 uv; void main(){ uv=p.xy; gl_Position = p; '
        + '}'],
    ['version 300 es', '#version 300 es\n'
        + 'precision highp float; in vec2 uv; out vec4 c; void main(){ c = '
        + 'vec4(uv,0.,1.); }',
    '#version 300 es\n'
        + 'in vec4 p; out vec2 uv; void main(){ uv=p.xy; gl_Position = p; }'],
    ['version 310 es', '#version 310 es\n'
        + 'precision highp float; out vec4 c; void main(){ c = vec4(1.); }',
    '#version 310 es\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['version 320 es', '#version 320 es\n'
        + 'precision highp float; out vec4 c; void main(){ c = vec4(1.); }',
    '#version 320 es\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['precision in 110', 'precision mediump float; void main(){ gl_FragColor = vec4(1.); }'],
    ['precision in 120', '#version 120\n'
        + 'precision highp float; uniform lowp vec4 a; void main(){ gl_FragColor = '
        + 'a; }'],
    ['#ifdef GL_ES precision', '#ifdef GL_ES\n'
        + 'precision mediump float;\n'
        + '#endif\n'
        + 'void main(){ gl_FragColor = vec4(1.); }'],
    ['110 float x = 1', 'void main(){ float x = 1; gl_FragColor = vec4(x); }'],
    ['110 vec*int', 'uniform float a; void main(){ gl_FragColor = vec4(a * 2); }'],
    ['110 max(x,0)', 'uniform float a; void main(){ gl_FragColor = vec4(max(a, 0)); }'],
    ['110 pow(x,2)', 'uniform float a; void main(){ gl_FragColor = vec4(pow(a, 2)); }'],
    ['110 clamp(x,0,1)', 'uniform float a; void main(){ gl_FragColor = vec4(clamp(a, 0, 1)); }'],
    ['120 const array init', '#version 120\n'
        + 'const float k[2] = float[2](0.5, 1.0); void main(){ gl_FragColor = '
        + 'vec4(k[1]); }'],
    ['110 array ctor', 'const float k[2] = float[2](0.5, 1.0); void main(){ gl_FragColor = '
        + 'vec4(k[1]); }'],
    ['110 mat3(mat4)', 'uniform mat4 m; void main(){ gl_FragColor = vec4(mat3(m)*vec3(1.),1.); }'],
    ['110 mat3(m[0].xyz..)', 'uniform mat4 m; void main(){ gl_FragColor = '
        + 'vec4(mat3(m[0].xyz,m[1].xyz,m[2].xyz)*vec3(1.),1.); }'],
    ['ext lod frag', '#extension GL_ARB_shader_texture_lod : enable\n'
        + 'uniform sampler2D t; void main(){ gl_FragColor = texture2DLod(t, '
        + 'vec2(0.), 0.)+texture2DGradARB(t,vec2(0.),vec2(0.),vec2(0.)); }'],
    ['EXT_gpu_shader4', '#extension GL_EXT_gpu_shader4 : enable\n'
        + 'uniform sampler2DArray t; uniform usampler2D u; flat varying int k; void '
        + 'main(){ gl_FragColor = texture2DArray(t, '
        + 'vec3(0.))+vec4(texelFetch2D(u,ivec2(0),0))+float(k); }',
    '#extension GL_EXT_gpu_shader4 : enable\n'
        + 'flat varying int k; void main(){ k=gl_VertexID; gl_Position = gl_Vertex; }'],
    ['gpu_shader4 b', '#extension GL_EXT_gpu_shader4 : require\n'
        + 'uniform sampler2D t; void main(){ ivec2 s = textureSize2D(t,0); '
        + 'gl_FragColor = texelFetch2D(t, s/2, 0) + float(3%2) + float(5&1); }'],
    ['gpu4 unsigned', '#extension GL_EXT_gpu_shader4 : enable\n'
        + 'uniform unsigned int a; void main(){ unsigned int b = a & 3u; uvec2 c = '
        + 'uvec2(b); gl_FragColor = vec4(float(c.x)); }'],
    ['gpu4 varying out', '#extension GL_EXT_gpu_shader4 : enable\n'
        + 'varying out vec4 c; void main(){ c = vec4(1.); }'],
    ['gpu4 grad offs', '#extension GL_EXT_gpu_shader4 : enable\n'
        + 'uniform sampler2D t; void main(){ gl_FragColor = '
        + 'texture2DGrad(t,vec2(0.),vec2(0.),vec2(0.))+texture2DLod(t,vec2(0.),0.)+t'
        + 'exture2DOffset(t,vec2(0.),ivec2(1)); }'],
    ['gpu4 in 330', '#version 330 compatibility\n'
        + '#extension GL_EXT_gpu_shader4 : enable\n'
        + 'uniform sampler2D t; void main(){ gl_FragColor = '
        + 'texture2DLod(t,vec2(0.),0.)+texture2D(t,vec2(0.))+texelFetch2D(t,ivec2(0)'
        + ',0); }'],
    ['es100 lod+deriv', '#version 100\n'
        + '#extension GL_OES_standard_derivatives : enable\n'
        + '#extension GL_EXT_shader_texture_lod : enable\n'
        + '#extension GL_EXT_draw_buffers : require\n'
        + 'precision highp float; uniform sampler2D t; void main(){ gl_FragData[0] = '
        + 'texture2DLodEXT(t, vec2(0.), '
        + '0.)+dFdx(gl_FragCoord.x)+float(__VERSION__==100); }',
    '#version 100\n'
        + 'attribute vec4 p; void main(){ gl_Position = p; }'],
    ['es300 blocks', '#version 300 es\n'
        + 'precision highp float; precision highp sampler2DArray; layout(std140) '
        + 'uniform B { vec4 a; }; uniform sampler2DArray t; flat in int k; '
        + 'layout(location=0) out vec4 c; void main(){ c = '
        + 'a+texture(t,vec3(0.))+float(k)+float(packHalf2x16(vec2(1.))); }',
    '#version 300 es\n'
        + 'layout(location=0) in vec4 p; flat out int k; void main(){ k=gl_VertexID; '
        + 'gl_Position = p; }'],
    ['EXT_texture_array', '#extension GL_EXT_texture_array : enable\n'
        + 'uniform sampler2DArray t; void main(){ gl_FragColor = texture2DArray(t, '
        + 'vec3(0.)); }'],
    ['rect ext', '#extension GL_ARB_texture_rectangle : enable\n'
        + 'uniform sampler2DRect t; void main(){ gl_FragColor = texture2DRect(t, '
        + 'gl_FragCoord.xy); }'],
    ['draw_buffers', '#extension GL_ARB_draw_buffers : enable\n'
        + 'void main(){ gl_FragData[0] = vec4(1.); gl_FragData[1] = vec4(0.); }'],
    ['unknown ext enable', '#extension GL_FOO_bar : enable\n'
        + 'void main(){ gl_FragColor = vec4(1.); }'],
    ['ext after code', 'void f(){}\n'
        + '#extension GL_ARB_draw_buffers : enable\n'
        + 'void main(){ gl_FragColor = vec4(1.); }'],
    ['version after comment', '// x\n'
        + '/* y */\n'
        + '#version 120\n'
        + 'void main(){ gl_FragColor = vec4(1.); }'],
    ['main(void)', 'void main(void){ gl_FragColor = vec4(1.); };'],
    ['double semicolon', 'uniform vec4 a;; void main(){ gl_FragColor = a;; }'],
    ['CRLF + \\', '#define A(x) \\\r\n'
        + ' (x)\r\n'
        + 'void main(){ gl_FragColor = vec4(A(1.)); }\r\n'],
    ['gl_TexCoord dyn', 'varying vec4 a; void main(){ int i = 1; gl_FragColor = gl_TexCoord[i]; }',
        'void main(){ gl_TexCoord[0]=gl_MultiTexCoord0; '
        + 'gl_TexCoord[1]=gl_MultiTexCoord1; gl_Position = ftransform(); }'],
    ['330 frag w/ compat builtins', '#version 330 compatibility\n'
        + 'void main(){ gl_FragColor = gl_Color; }',
    '#version 330 compatibility\n'
        + 'void main(){ gl_Position = ftransform(); gl_FrontColor = gl_Color; }'],
    ['330 gl_FragColor no profile', '#version 330\n'
        + 'void main(){ gl_FragColor = vec4(1.); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['130 texture2D', '#version 130\n'
        + 'uniform sampler2D t; void main(){ gl_FragColor = texture2D(t, vec2(0.)); }'],
    ['330 texture2D', '#version 330\n'
        + 'uniform sampler2D t; out vec4 c; void main(){ c = texture2D(t, vec2(0.)); '
        + '}',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['330 varying', '#version 330\n'
        + 'varying vec2 u; out vec4 c; void main(){ c = vec4(u,0.,0.); }',
    '#version 330\n'
        + 'attribute vec4 p; varying vec2 u; void main(){ u=p.xy; gl_Position = p; }'],
    ['explicit location ext', '#version 150\n'
        + '#extension GL_ARB_explicit_attrib_location : enable\n'
        + 'layout(location=0) out vec4 c; void main(){ c = vec4(1.); }',
    '#version 150\n'
        + '#extension GL_ARB_explicit_attrib_location : enable\n'
        + 'layout(location=0) in vec4 p; void main(){ gl_Position = p; }'],
    ['location varyings 330 sso', '#version 330\n'
        + '#extension GL_ARB_separate_shader_objects : enable\n'
        + 'layout(location=0) in vec2 u; out vec4 c; void main(){ c = vec4(u,0.,0.); '
        + '}',
    '#version 330\n'
        + '#extension GL_ARB_separate_shader_objects : enable\n'
        + 'in vec4 p; layout(location=0) out vec2 u; void main(){ u=p.xy; '
        + 'gl_Position = p; }'],
    ['420pack in 330', '#version 330\n'
        + '#extension GL_ARB_shading_language_420pack : enable\n'
        + 'layout(binding=1) uniform sampler2D t; out vec4 c; void main(){ c = '
        + 'texture(t,vec2(0.)); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['bitfield ext', '#version 330\n'
        + '#extension GL_ARB_gpu_shader5 : enable\n'
        + 'out vec4 c; void main(){ c = vec4(bitfieldExtract(7,0,2)); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['shader_bit_encoding', '#version 330\n'
        + 'out vec4 c; void main(){ c = vec4(uintBitsToFloat(floatBitsToUint(1.))); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['clip distance', '#version 130\n'
        + 'void main(){ gl_FragColor=vec4(1.); }',
    '#version 130\n'
        + 'out float gl_ClipDistance[2]; void main(){ gl_Position=gl_Vertex; '
        + 'gl_ClipDistance[0]=1.; gl_ClipDistance[1]=1.; }'],
    ['precise/invariant', 'void main(){ gl_FragColor=vec4(1.); }',
        '#version 120\n'
        + 'invariant gl_Position; void main(){ gl_Position=gl_Vertex; }'],
    ['centroid varying', '#version 120\n'
        + 'centroid varying vec4 a; void main(){ gl_FragColor=a; }',
    '#version 120\n'
        + 'centroid varying vec4 a; void main(){ a=gl_Vertex; gl_Position=gl_Vertex; '
        + '}'],
    ['ternary struct/array for', '#version 120\n'
        + 'struct S { vec3 a; float b; }; uniform S s[3]; void main(){ vec4 '
        + 'c=vec4(0.); for(int i=0;i<3;i++) c+=vec4(s[i].a,s[i].b); gl_FragColor=c; }'],
    ['sampler array dyn', '#version 120\n'
        + 'uniform sampler2D t[4]; void main(){ vec4 c=vec4(0.); for(int '
        + 'i=0;i<4;i++) c+=texture2D(t[i], vec2(.5)); gl_FragColor=c; }'],
    ['fwidth discard kill', 'void main(){ if (fwidth(gl_FragCoord.x) > 2.) discard; '
        + 'gl_FragColor=vec4(1.); }'],
    ['noise', 'void main(){ gl_FragColor=vec4(noise1(1.), noise3(vec2(1.))); }'],
    ['int % 110', 'void main(){ int a = 5; gl_FragColor=vec4(float(a - a/2*2)); }'],
    ['bool to float ctor', 'uniform bool b; void main(){ gl_FragColor=vec4(float(b)); }'],
    ['shadow2D', 'uniform sampler2DShadow t; void main(){ gl_FragColor=shadow2D(t, '
        + 'vec3(.5))+shadow2DProj(t,vec4(.5)); }'],
    ['460 draw params', '#version 460\n'
        + 'out vec4 c; void main(){ c=vec4(1.); }',
    '#version 460\n'
        + 'in vec4 p; void main(){ gl_Position = p + '
        + 'float(gl_BaseVertex+gl_BaseInstance+gl_DrawID); }'],
    ['a function named and never written',
        'float f(); void main(){ gl_FragColor=vec4(1.); return; }'],
    ['implicit int ctor idx', '#version 120\n'
        + 'uniform vec4 a[4]; void main(){ gl_FragColor=a[int(gl_FragCoord.x)]; }'],
    ['hex color uint', '#version 130\n'
        + 'void main(){ uint a = 0xFFu; gl_FragColor=vec4(float(a & 15u)); }'],
    ['double', '#version 400\n'
        + 'out vec4 c; uniform double d; void main(){ c=vec4(float(d*2.0lf)); }',
    '#version 400\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['#pragma/#line', '#pragma optimize(on)\n'
        + '#line 5\n'
        + 'void main(){ gl_FragColor=vec4(1.); }'],
    ['#include guard __VERSION__', '#if __VERSION__ >= 130\n'
        + '#define X 1.\n'
        + '#else\n'
        + '#define X 0.\n'
        + '#endif\n'
        + 'void main(){ gl_FragColor=vec4(X); }'],
    ['its own transpose', '#version 120\n'
        + 'uniform mat3 m; mat3 transpose(mat3 a){ return mat3(a[0].x,a[1].x,a[2].x,'
        + 'a[0].y,a[1].y,a[2].y,a[0].z,a[1].z,a[2].z); } void main(){ gl_FragColor = '
        + 'vec4(transpose(m)[0],1.); }'],
    ['its own max beside the built-in ones', '#version 330\n'
        + 'uniform vec3 a; out vec4 c; float max(vec3 v){ return max(v.x, max(v.y, v.z)); } '
        + 'void main(){ c = vec4(max(a)); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['an array returned in 120', '#version 120\n'
        + 'float[2] f(){ return float[2](1.,2.); } void main(){ gl_FragColor = vec4(f()[1]); }'],
    ['gl_MaxTextureImageUnits in 330', '#version 330\n'
        + 'out vec4 c; void main(){ c = vec4(float(gl_MaxTextureImageUnits)); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['#if of no macro', '#if SHADOWS\n'
        + '#error no\n'
        + '#endif\n'
        + '#if defined(GL_ES) && GL_ES == 1\n'
        + '#error no\n'
        + '#endif\n'
        + 'void main(){ gl_FragColor=vec4(1.); }'],
    ['##', '#version 130\n'
        + '#define JOIN(a, b) a##b\n'
        + 'uniform vec4 light3; void main(){ gl_FragColor=JOIN(light, 3) * JOIN(1, .5); }'],
    ['an argument of nothing', '#define OPTIONAL(a) a 1.\n'
        + 'void main(){ gl_FragColor=vec4(OPTIONAL()); }'],
    ['#ifdef of an extension', '#version 330\n'
        + '#ifndef GL_ARB_gpu_shader5\n'
        + '#error no\n'
        + '#endif\n'
        + 'out vec4 c; void main(){ c=vec4(1.); }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['lines that end with CR', '#version 120\r'
        + '// a comment\r'
        + 'void main(){ gl_FragColor=vec4(1.); }\r'],
    ['a comment continued in 420', '#version 420\n'
        + '// a comment \\\n'
        + 'that goes on\n'
        + 'out vec4 c; void main(){ c=vec4(1.); }',
    '#version 420\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['array of arrays', '#version 430\n'
        + 'uniform vec4 a[2][3]; uniform int i; out vec4 c; void main(){ c=a[1][i]; }',
    '#version 430\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['array attribute', 'varying vec4 c; void main(){ gl_FragColor = c; }',
        '#version 150 compatibility\n'
        + 'in vec4 p; in vec2 a[3]; uniform int i; varying vec4 c; '
        + 'void main(){ gl_Position = p; c = vec4(a[i], a[2]); }'],
    ['NUL/utf8 comment', '// \u00e9\u00fc\n'
        + 'void main(){ gl_FragColor=vec4(1.); }'],
];

/** @type {[string, RegExp, string, string?][]} */
export const REFUSED = [
    ['110 1.0f', /float suffix/, 'void main(){ float x = 1.0f; gl_FragColor = vec4(x); }'],
    ['120 1.0f', /float suffix/, '#version 120\n'
        + 'void main(){ float x = 1.0f; gl_FragColor = vec4(x); }'],
    ['110 half/float2', /syntax error/, 'void main(){ float2 a = float2(1.); gl_FragColor = vec4(a,a); }'],
    ['110 saturate', /no matching/, 'void main(){ gl_FragColor = saturate(vec4(1.)); }'],
    ['110 lerp', /no matching/, 'void main(){ gl_FragColor = lerp(vec4(1.),vec4(0.),.5); }'],
    ['110 texture2DLod frag', /vertex shader only/, 'uniform sampler2D t; void main(){ gl_FragColor = texture2DLod(t, '
        + 'vec2(0.), 0.); }'],
    ['330 ftransform core', /no matching/, '#version 330\n'
        + 'out vec4 c; void main(){ c=vec4(1.); }',
    '#version 330\n'
        + 'void main(){ gl_Position = ftransform(); }'],
    ['420 gl_FragColor core', /undeclared/, '#version 420\n'
        + 'void main(){ gl_FragColor=vec4(1.); }',
    '#version 420\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['330 both FragColor and out', /cannot write both/, '#version 330\n'
        + 'out vec4 c; void main(){ c=vec4(1.); gl_FragColor=c; }',
    '#version 330\n'
        + 'in vec4 p; void main(){ gl_Position = p; }'],
    ['rect no ext', /reserved word/, 'uniform sampler2DRect t; void main(){ gl_FragColor = texture2DRect(t, '
        + 'gl_FragCoord.xy); }'],
    ['version after define', /must occur before/, '#define A 1\n'
        + '#version 120\n'
        + 'void main(){ gl_FragColor = vec4(1.); }'],
    ['int main', /void main/, 'int main(){ gl_FragColor = vec4(1.); return 0; }'],
    ['uniform init 110', /needs version 120/, 'uniform float a = 1.0; void main(){ gl_FragColor = vec4(a); }'],
    ['varying modify frag', /l-value required/, 'varying vec4 a; void main(){ a = vec4(1.); gl_FragColor = a; }',
        'varying vec4 a; void main(){ a=vec4(1.); gl_Position = gl_Vertex; }'],
    ['130 uint = int', /cannot convert/, '#version 130\n'
        + 'void main(){ uint a = 1; gl_FragColor=vec4(float(a)); }'],
    ['#line file', /source string number/, '#line 5 "a.glsl"\n'
        + 'void main(){ gl_FragColor=vec4(1.); }'],
];
