# The OpenGL Shading Language in Rust

GLSL 1.10 to 4.60: a shader's text checked and made a tree, shaders linked into a program, a
stage of the program written as WGSL. It knows no OpenGL state, no WebGPU and no JavaScript.

| file | what it is |
| --- | --- |
| `preprocess.rs` | the strings of a shader into tokens: directives, macros |
| `parse.rs`, `tree.rs` | the grammar, and the tree as written: names are names |
| `versions.rs`, `types.rs`, `builtins.rs`, `catalog.rs` | what each version, profile and extension has |
| `check.rs`, `expressions.rs`, `qualifiers.rs`, `fold.rs`, `elementary.rs` | the rules of meaning, which make the tree a `Shader`, and the arithmetic of constants |
| `shader.rs` | a checked shader: names resolved, types given, conversions and constants explicit |
| `layout.rs` | std140 and std430 |
| `link.rs`, `link_stages.rs`, `feedback.rs` | shaders made a `Program`: stages, what passes between them, uniforms with their places |
| `wgsl*.rs` | a writer of a `Program`'s stage: WGSL, without the entry point, which is the renderer's |
| `spirv.rs`, `spirv_lift.rs` | a SPIR-V module read, and an entry point of it written as GLSL 4.60 |
| `heap.rs` | memory for all of it, from the run's |
| `lib.rs` | the whole as a library, which the renderer is linked with |
| `gate.rs`, `gate.*.js`, `random.fixture.js`, `corpus.json.gz` | the gate |

`mod.rs` has the entry, `compile`, then `link::link` and `wgsl::write`. A program of any
stages links, and each stage is written. WGSL has none of those between the vertex and the fragment
one: a geometry stage is a compute pass, its entry point written too (`wgsl_passes.rs`), and
so are the control stage and an evaluation stage's run.

**The caller gives the stack.** What walks a shader recurses: `mod.rs` refuses one nested deeper
than `DEPTH`, and that deep it takes up to 1 MB (`STACK`).

**The gate.** The JavaScript in `../../opengl/glsl-*.js` is the reference: logs, attributes,
uniforms and the WGSL itself are the same text, and `npm run cdp:language` compares what the two
renderers draw with it. After a change here:

```sh
node modules/core/scripts/build-shader-language.mjs
cd modules/core && node --import ../cork/src/testing/workspace.preload.js --test \
    "src/layers/graphics/opengl-core/shader-language/*.itest.js"
```

`tools/generators/glsl-corpus.mjs` gathers the corpus again when a test of OpenGL brings a shader,
`tools/generators/glsl-functions.mjs` writes `catalog.rs` from the specification.
