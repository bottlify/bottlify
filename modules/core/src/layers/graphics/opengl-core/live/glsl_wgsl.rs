/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A program of GLSL in a pipeline's text. The language writes each stage's declarations and
// functions; what is here stands between them and the renderer's entry points: fetched
// attributes, what passes from stage to stage, built-in variables, and the textures' slots. A
// stage the program has not is the renderer's own.
use crate::glsl::{Executable, Kept, WRITTEN};
use crate::shader_language::link::{fixed_location, slots};
use crate::shader_language::types::{Base, Dim, Type};
use crate::shader_language::versions::Stage;
use crate::shader_language::wgsl::{Look, Passed, StageText};
use crate::shader_language::wgsl_passes::{evaluation_registers, from_register};

/// An input of a compute stage and WGSL's built-in value of it.
const COMPUTED: [(&str, &str, &str); 5] = [
    ("gl_GlobalInvocationID", "global_invocation_id", "vec3u"),
    ("gl_LocalInvocationID", "local_invocation_id", "vec3u"),
    ("gl_WorkGroupID", "workgroup_id", "vec3u"),
    ("gl_NumWorkGroups", "num_workgroups", "vec3u"),
    ("gl_LocalInvocationIndex", "local_invocation_index", "u32"),
];

struct Language<'a> {
    exe: &'a Executable,
    vertex: Option<StageText>,
    fragment: Option<StageText>,
    compute: Option<StageText>,
    geometry: Option<StageText>,
    control: Option<StageText>,
    evaluation: Option<StageText>,
    /// The draw of what a geometry stage made: its vertices are read where its pass put them.
    through: bool,
    /// What passes between two stages of the program.
    fields: Vec<Passed>,
    two_side: bool,
}

impl Language<'_> {
    fn whole(&self) -> bool {
        (self.vertex.is_some() || self.through) && self.fragment.is_some()
    }

    fn vertex_writes(&self, name: &str) -> bool {
        if self.through {
            // For a fragment stage that is no program's, as a vertex stage gives them.
            return self.fields.iter().any(|one| one.to.strip_prefix('v')
                .is_some_and(|to| to.split('[').next() == Some(name)));
        }
        self.vertex.is_some() && self.exe.reads(Stage::Vertex, name)
    }

    fn fragment_reads(&self, name: &str) -> bool {
        self.fragment.is_some() && self.exe.reads(Stage::Fragment, name)
    }

    fn clips(&self) -> bool {
        self.vertex_writes("gl_ClipDistance") || self.vertex_writes("gl_ClipVertex")
    }

    /// Whether the fragment stage reads its primitive's number and no stage before gives it.
    fn counts(&self) -> bool {
        self.fragment_reads("gl_PrimitiveID")
            && !self.fields.iter().any(|one| one.to == "fgl_PrimitiveID")
    }

    /// The number of a primitive from the device's, which counts what it is given: triangles and
    /// lines. None where it counts none, or others than the program's.
    pub(super) fn counted(&self, s: &State) -> Option<&'static str> {
        let apart = s[PIPE + 7] & (8 | polygon::BOUNDARY) != 0;
        if !self.counts() || apart || !texels::can(texels::COUNTS_PRIMITIVES) { return None; }
        Some(match s[PIPE + 7] & (raster::QUADS | raster::POLYGON) {
            0 => "i32(counted)",
            raster::QUADS => "i32(counted/2u)",
            _ => "0i",
        })
    }

    /// Whether the fragment stage has to know which way it faces.
    fn faces(&self) -> bool {
        self.fragment_reads("gl_FrontFacing")
            || self.two_side && self.fields.iter().any(|one| one.to.starts_with("back "))
    }

    /// A built-in input whose value the other stage is asked for: of a fragment stage after the
    /// renderer's vertices.
    fn asks(&self, name: &str) -> bool {
        self.vertex.is_none() && !self.through && self.fragment_reads(name)
    }
}

impl<'a> Shader<'a> {
    /// The program's own text, and the structure its uniforms are in: what is not GLSL's in a
    /// pipeline with it is read as `u.a[..]`.
    fn language(&mut self) -> Option<Option<Language<'a>>> {
        let state = self.state;
        let Some(exe) = glsl::active(state).filter(|_| glsl::running(state)) else {
            return Some(None);
        };
        let layout = exe.layout.as_ref()?;
        let kind = state[PIPE + 7];
        let through = kind & (raster::THROUGH | raster::CAPTURES) == raster::THROUGH;
        // A pass is of one stage, and the draw after one of those left for it.
        let has = |stage| match kind & (raster::CAPTURES | raster::GEOMETRY | raster::CONTROL
            | raster::EVALUATION | raster::THROUGH) {
            0 => true,
            raster::GEOMETRY => stage == Stage::Geometry,
            raster::CONTROL => stage == Stage::TessControl,
            raster::EVALUATION => stage == Stage::TessEvaluation,
            raster::THROUGH => stage == Stage::Fragment
                || (stage == Stage::TessEvaluation && kind & raster::TESSELLATED != 0),
            _ => stage == Stage::Vertex,
        };
        let two_side = glsl::two_sided(state);
        let fields = glsl::fields(state, exe);
        let limited = kind & raster::TESSELLATED != 0;
        self.uniforms = "u.a[";
        let mut texts = [const { None }; 6];
        for (k, (stage, ..)) in WRITTEN.into_iter().enumerate() {
            if !exe.has(stage) || !has(stage) {
                continue;
            }
            let plain = layout.texts[k].as_ref()?;
            let looks = self.samplers(exe, plain)?;
            let look = |sampler: usize| looks.iter().find(|one| one.0 == sampler)
                .map_or(Look::default(), |one| one.1);
            texts[k] = Some(exe.text_passing(stage, &look, layout.bound(stage), &fields,
                limited).ok()?);
        }
        let [vertex, fragment, compute, geometry, control, evaluation] = texts;
        let mut head = String::from("struct Draw{");
        let all = [&vertex, &fragment, &compute, &geometry, &control, &evaluation];
        for (k, text) in all.into_iter().enumerate() {
            let (_, member, block) = WRITTEN[k];
            let Some(text) = text else {
                // Its room is there all the same.
                if let Some(words) = layout.room(k) {
                    head += &format!("{}:array<vec4u,{}>,", &member[2..], words / 4);
                }
                continue;
            };
            self.code.push_str(&text.code);
            self.code.push('\n');
            if text.plan.is_some() {
                head += &format!("{}:{block},", &member[2..]);
            }
        }
        for one in &layout.kept {
            if let Kept::Far { index, .. } = *one {
                self.code.push_str(&format!("@group(1) @binding({}) var<storage,read> \
                    far{index}:array<vec4u,{}>;\n", one.word() & 255,
                    exe.linked.blocks[index].size.div_ceil(16)));
            }
        }
        for (kind, block, vectors) in layout.blocks() {
            head += &format!("{kind}{block}:array<vec4u,{vectors}>,");
        }
        self.head = head;
        // What the library of the language reads of the scene.
        if self.code.contains("uniforms.") {
            add!(self, "struct Scene{misc:vec4f,modelViewProjection:mat4x4f}\n",
                "var<private> uniforms:Scene;\n");
        }
        Some(Some(Language { exe, vertex, fragment, compute, geometry, control, evaluation, through, fields,
            two_side }))
    }

    /// Gives each sampler a stage reads a slot of its own, and answers what the text has of their
    /// textures.
    fn samplers(&mut self, exe: &Executable, text: &StageText) -> Option<Vec<(usize, Look)>> {
        let mut looks = Vec::new();
        for &sampler in &text.samplers {
            let unit = exe.unit(sampler);
            let texture = &exe.linked.samplers[sampler].texture;
            let target = match (texture.dim, texture.array) {
                _ if texture.ms => (texture::MS_SLOT + texture.array as usize) as u32,
                (Dim::Cube, false) => 1,
                (Dim::D1, false) => 2,
                (Dim::D1, true) => texture::ROWS_SLOT as u32,
                (Dim::D3, _) => 3,
                (Dim::D2, true) => 4,
                (Dim::Cube, true) => 5,
                (Dim::Rect, _) => texture::RECTANGLE_SLOT as u32,
                (Dim::Buffer, _) => texture::BUFFER_SLOT as u32,
                _ => 0,
            };
            let named = text.coarse.contains(&sampler);
            let compares = if texture.shadow { COMPARES | if named { COARSE } else { 0 } } else { 0 };
            let numbers = match texture.sampled {
                Base::Uint => texels::UNSIGNED,
                Base::Int => texels::SIGNED,
                _ => texels::FLOATS,
            };
            let word = 1 | (unit as u32) << 2 | NAMED | compares | target << TARGET | numbers << NUMBERS;
            let key = key(self.state, unit, word);
            let name = Some(sampler);
            let slot = match self.names.iter().position(|one| *one == name) {
                Some(slot) => slot,
                None => {
                    let free = |k: &usize| self.slots[TEXTURES_AT + k] == 0;
                    // A fragment stage of the renderer's own has its units from the first slot up.
                    let shared = !exe.has(Stage::Fragment);
                    if shared { (0..TEXTURES).rev().find(free) } else { (0..TEXTURES).find(free) }?
                }
            };
            self.names[slot] = name;
            self.slots[TEXTURES_AT + slot] = keyed(word, key);
            looks.push((sampler, if texture.shadow { texture::coarse_look(key) }
                else { texture::look(key, numbers) }));
            let id = self.state[texture::binding(unit, target as usize)] as usize;
            if named && texture.dim == Dim::Cube && unsafe { sampler::mips(self.state, unit, id) } {
                glsl::lose("a smaller level of a cube of depths compared by textureLod, textureGrad or \
                    a bias, or of whole numbers: the largest is read");
            }
        }
        Some(looks)
    }

    /// The scene's values a stage reads.
    fn scene(&mut self, text: &StageText) -> Option<()> {
        if text.code.contains("uniforms.misc") {
            add!(self, "uniforms.misc=vec4f(0.,0.,",
                if framebuffer::offscreen(self.state) { "-1." } else { "1." }, ",",
                self.state[HEIGHT] as usize, ".);");
        }
        if text.code.contains("uniforms.modelViewProjection") {
            add!(self, "uniforms.modelViewProjection=");
            self.matrix(MVP)?;
            add!(self, ";");
        }
        Some(())
    }

    fn start(&mut self, text: &StageText) -> Option<()> {
        for line in &text.initial {
            add!(self, &**line, "\n");
        }
        Some(())
    }

    /// A compute stage whole: its entry point is given what it reads, and nothing is left of it.
    fn language_compute(&mut self, language: &Language) -> Option<()> {
        let text = language.compute.as_ref()?;
        let exe = language.exe;
        let [x, y, z] = exe.linked.local_size.unwrap_or([1; 3]);
        add!(self, "@compute @workgroup_size(", x as usize, ",", y as usize, ",", z as usize,
            ") fn computeMain(");
        let read = COMPUTED.iter().filter(|one| exe.reads(Stage::Compute, one.0));
        for (name, builtin, ty) in read.clone() {
            add!(self, "@builtin(", *builtin, ") ", *name, ":", *ty, ",");
        }
        add!(self, "){\n");
        for (name, ..) in read {
            add!(self, "c", *name, "=", *name, ";");
        }
        self.scene(text)?;
        self.start(text)?;
        add!(self, "cmain();}\n");
        // A structure has a member at the least.
        self.count = self.count.max(1);
        Some(())
    }

    /// The vertex stage as a pass that captures what it gives (`glsl_capture.rs`).
    fn language_capture(&mut self, language: &Language) -> Option<()> {
        let through = self.state[PIPE + 7] & raster::THROUGH != 0;
        let written = glsl::write_capture(language.exe, language.vertex.as_ref()?, through)?;
        self.code.push_str(&written.declared);
        self.code.push_str(&written.entry);
        self.count = glsl::NUMBERS;
        Some(())
    }

    /// The geometry stage's pass, which the language writes whole; its numbers are the first here.
    fn language_geometry(&mut self, language: &Language) -> Option<()> {
        let entry = language.geometry.as_ref()?.entry.as_ref()?;
        self.code.push_str("fn gsGiven()->GsParams{let n=bitcast<vec4u>(u.a[0]);\
            return GsParams(n.x,n.y,0u,0u);}\n");
        self.code.push_str(&entry.replacen("fn geometryMain", "fn computeMain", 1));
        self.code.push('\n');
        self.count = 1;
        Some(())
    }

    /// The control stage's pass, its numbers the first here.
    fn language_control(&mut self, language: &Language) -> Option<()> {
        let entry = language.control.as_ref()?.entry.as_ref()?;
        self.code.push_str("fn tcGiven()->TcParams{let n=bitcast<vec4u>(u.a[0]);\
            return TcParams(n.x,n.y,n.z,0u);}\n");
        self.code.push_str(&entry.replacen("fn controlMain", "fn computeMain", 1));
        self.code.push('\n');
        self.count = 1;
        Some(())
    }

    /// The evaluation stage as a pass before a geometry stage: an invocation an index, none past
    /// those the tessellator wrote.
    fn language_evaluation(&mut self, language: &Language) -> Option<()> {
        let run = language.evaluation.as_ref()?.entry.as_ref()?;
        let registers = evaluation_registers(&language.exe.linked);
        add!(self, "@group(1) @binding(5) var<storage,read_write> teOut:array<vec4u>;\n\
            @group(1) @binding(6) var<storage,read> teLimit:array<u32>;\n\
            @compute @workgroup_size(64)\nfn computeMain(@builtin(global_invocation_id) id:vec3u){\n\
            let teVertex=id.x+id.y*4194240u;if(teVertex>=teLimit[0]){return;}\n\
            let teParams=array<vec4u,2>(bitcast<vec4u>(u.a[0]),bitcast<vec4u>(u.a[1]));\n",
            &**run, "\nlet teTo=teVertex*", registers.len(), "u;\n");
        for (k, one) in registers.iter().enumerate() {
            add!(self, "teOut[teTo+", k, "u]=", &**one, ";\n");
        }
        add!(self, "}\n");
        self.count = 2;
        Some(())
    }

    /// The same as the draw's vertex stage.
    fn language_tessellated(&mut self, language: &Language) -> Option<()> {
        let run = language.evaluation.as_ref()?.entry.as_ref()?;
        add!(self, "let teVertex=corner;let teParams=array<vec4u,2>(bitcast<vec4u>(");
        self.uniform(TESSELLATION, 1)?;
        add!(self, "),bitcast<vec4u>(");
        self.uniform(TESSELLATION + 4, 1)?;
        add!(self, "));\n", &**run, "\no.position=egl_Position;");
        for (k, one) in language.fields.iter().enumerate() {
            self.given(language, k, &one.from)?;
        }
        self.fixed_outputs(language)
    }

    /// The vertex stage of the draw after it: a vertex out of the registers it was left in.
    fn language_through(&mut self, language: &Language) -> Option<()> {
        if language.vertex_writes("gl_TexCoord") {
            add!(self, "var vgl_TexCoord:array<vec4f,8>;");
        }
        if language.evaluation.is_some() { return self.language_tessellated(language); }
        add!(self, "let base=corner*", 1 + glsl::vertex_fields(self.state, language.exe),
            "u;o.position=bitcast<vec4f>(gsVertices[base]);");
        for (k, one) in language.fields.iter().enumerate() {
            let value = from_register(&format!("gsVertices[base+{}u]", k + 1), &one.ty);
            self.given(language, k, &value)?;
            // A vertex of another viewport or layer than the draw is for is out of the clip volume.
            if let Some(lane) = one.to.strip_prefix("route ") {
                add!(self, "{let r=bitcast<vec4i>(");
                self.uniform(ROUTE, 1)?;
                add!(self, ").", lane, ";if(r>=0&&r!=", &*value,
                    "){o.position=vec4f(2.0,2.0,2.0,1.0);}}");
            }
        }
        self.fixed_outputs(language)
    }

    /// A value the last stage before the fragments gives: to the program's fragment stage, or by its
    /// name to what `fixed_outputs` and the renderer's own stage take.
    fn given(&mut self, language: &Language, k: usize, value: &str) -> Option<()> {
        let to = &*language.fields[k].to;
        if language.fragment.is_some() {
            add!(self, "o.i", k, "=", value, ";");
        } else if to.starts_with('v') {
            add!(self, if to.contains('[') { "" } else { "var " }, to, "=", value, ";");
        }
        Some(())
    }

    /// What the renderer's own fragment stage takes of the program's vertices.
    fn fixed_outputs(&mut self, language: &Language) -> Option<()> {
        if language.fragment.is_some() { return Some(()); }
        let colour = language.vertex_writes("gl_FrontColor");
        add!(self, "o.color=", if colour { "vgl_FrontColor" } else { "vec4f(1.)" }, ";");
        for k in 0..8 {
            if language.vertex_writes("gl_TexCoord") {
                add!(self, "o.t", k, "=vgl_TexCoord[", k, "];");
            } else {
                add!(self, "o.t", k, "=vec4f(0.,0.,0.,1.);");
            }
        }
        Some(())
    }

    /// The vertex stage in its entry point: what it is given, `vmain`, what it gives.
    fn language_vertex(&mut self, language: &Language) -> Option<()> {
        let text = language.vertex.as_ref()?;
        self.scene(text)?;
        let program = &language.exe.linked;
        for one in &program.attributes {
            let to = format!("vg_{}", one.name);
            self.attribute(&to, &one.ty, one.location as usize, true)?;
        }
        for name in &program.builtin_attributes {
            let ty = match &**name {
                "gl_Normal" => crate::shader_language::types::VEC3,
                "gl_FogCoord" => crate::shader_language::types::FLOAT,
                _ => crate::shader_language::types::VEC4,
            };
            self.attribute(&format!("v{name}"), &ty, fixed_location(name) as usize, false)?;
        }
        let points = self.state[PIPE + 7] & 8 != 0;
        if language.vertex_writes("gl_VertexID") {
            add!(self, "vgl_VertexID=i32(", if points { "v.instance" } else { "corner" },
                ")+u.v.id_bias.x;");
        }
        for (name, lane) in [("gl_BaseVertex", "y"), ("gl_BaseInstance", "z"), ("gl_DrawID", "w")] {
            if language.vertex_writes(name) {
                add!(self, "v", name, "=u.v.id_bias.", lane, ";");
            }
        }
        if language.vertex_writes("gl_InstanceID") {
            add!(self, "vgl_InstanceID=", if points { "" } else { "i32(v.instance)+" },
                "bitcast<vec4i>(");
            self.uniform(instances::ORDINAL, 0)?;
            add!(self, ").x;");
        }
        self.start(text)?;
        add!(self, "vmain();\no.position=vgl_Position;");
        if language.fragment.is_some() {
            for (k, one) in language.fields.iter().enumerate() {
                add!(self, "o.i", k, "=", &*one.from, ";");
            }
        }
        self.fixed_outputs(language)
    }

    /// An attribute of any type from the vec4s of its locations, a column each. The program's `own`
    /// has without an array the value glVertexAttrib gave it, and no colour or normal.
    fn attribute(&mut self, to: &str, ty: &Type, at: usize, own: bool) -> Option<()> {
        if let Type::Array(made) = ty {
            let step = slots(&made.0) as usize;
            return (0..made.1 as usize).try_for_each(|k| {
                self.attribute(&format!("{to}[{k}]"), &made.0, at + k * step, own)
            });
        }
        let (base, cols, rows) = match *ty {
            Type::Scalar(base) => (base, 1, 1),
            Type::Vector(base, rows) => (base, 1, rows as usize),
            Type::Matrix { base, cols, rows } => (base, cols as usize, rows as usize),
            _ => return None,
        };
        let cast = match (base, rows) {
            (Base::Int, 1) => "i32(".into(),
            (Base::Uint, 1) => "u32(".into(),
            (Base::Int, _) => format!("vec{rows}i("),
            (Base::Uint, _) => format!("vec{rows}u("),
            _ => String::new(),
        };
        for c in 0..cols {
            add!(self, to);
            if cols > 1 {
                add!(self, "[", c, "]");
            }
            add!(self, "=", &*cast);
            let k = at + c * ty.column_slots();
            if own && self.state[ATTR + k * 8 + 3] == 0 {
                self.uniform(vao::CURRENT_BASE + k * 4, 1)?;
            } else {
                self.attr(k)?;
            }
            add!(self, ["", ".x", ".xy", ".xyz", ""][rows]);
            if !cast.is_empty() {
                add!(self, ")");
            }
            add!(self, ";");
        }
        Some(())
    }

    /// The fragment stage in its entry point: what it is given, `fmain`, its first colour.
    fn language_fragment(&mut self, language: &Language) -> Option<()> {
        let program = &language.exe.linked;
        let text = language.fragment.as_ref()?;
        self.scene(text)?;
        let facing = if self.state[PIPE + 7] & polygon::BACK != 0 { "false" } else { "front" };
        if language.whole() {
            let mut fields = language.fields.iter().enumerate().peekable();
            while let Some((k, one)) = fields.next() {
                if let Some(lane) = one.to.strip_prefix("route ") {
                    let name = if lane == "x" { "gl_ViewportIndex" } else { "gl_Layer" };
                    let stage = program.stage(Stage::Fragment);
                    if stage.is_some_and(|one| one.uses(name)) {
                        add!(self, "f", name, "=v.i", k, ";");
                    }
                    continue;
                }
                add!(self, &*one.to, "=");
                match fields.next_if(|(_, next)| next.to.starts_with("back ")) {
                    Some((back, _)) => {
                        add!(self, "select(v.i", back, ",v.i", k, ",", facing, ");");
                    }
                    None => add!(self, "v.i", k, ";"),
                }
            }
        } else {
            for (name, from) in [("gl_Color", "v.color"), ("gl_FogFragCoord", "v.fog")] {
                if language.asks(name) {
                    add!(self, "f", name, "=", from, ";");
                }
            }
            if language.asks("gl_SecondaryColor") {
                let shine = lighting::active(self.state) && lighting::separate(self.state);
                add!(self, "fgl_SecondaryColor=",
                    if shine { "vec4f(v.shine,1.);" } else { "v.extra;" });
            }
            if language.asks("gl_TexCoord") {
                for k in 0..8 {
                    add!(self, "fgl_TexCoord[", k, "]=v.t", k, ";");
                }
            }
        }
        if language.fragment_reads("gl_FragCoord") {
            // A target of the program's lies with its first row at the bottom, the window does not.
            let (upper, whole) = program.stage(Stage::Fragment)
                .map_or((false, false), |one| one.pixel_places());
            let offscreen = framebuffer::offscreen(self.state);
            add!(self, "fgl_FragCoord=");
            if offscreen != upper {
                add!(self, "v.position;");
            } else {
                add!(self, "vec4f(v.position.x,");
                if offscreen {
                    add!(self, "f32(bitcast<u32>(");
                    self.uniform(framebuffer::H, 0)?;
                    add!(self, ".x))");
                } else {
                    add!(self, self.state[HEIGHT] as usize, ".");
                }
                add!(self, "-v.position.y,v.position.zw);");
            }
            if whole {
                add!(self, "fgl_FragCoord-=vec4f(.5,.5,0.,0.);");
            }
        }
        if language.fragment_reads("gl_FrontFacing") {
            add!(self, "fgl_FrontFacing=", facing, ";");
        }
        if let Some(number) = language.counted(self.state) {
            add!(self, "fgl_PrimitiveID=", number, ";");
        } else if language.counts() {
            glsl::lose("gl_PrimitiveID is 0 in a fragment shader: the device has no primitive-index, \
                or the draw is of wide points or of outlines");
        }
        // A pixel has one sample, at its middle, as a point has.
        for name in ["gl_PointCoord", "gl_SamplePosition"] {
            if language.fragment_reads(name) {
                add!(self, "f", name, "=vec2f(.5);");
            }
        }
        if language.fragment_reads("gl_SampleMaskIn") {
            add!(self, "fgl_SampleMaskIn[0]=1i;");
        }
        self.start(text)?;
        add!(self, "fmain();\ncol=");
        self.fragment_color(language.exe, 0, 0, texels::FLOATS)?;
        add!(self, ";");
        Some(())
    }

    /// What the program writes to a draw buffer that takes some numbers, `index` 1 the blend's second
    /// source: what has fewer components
    /// has zeros for the others and is opaque. Whole ones of another kind, or of none, are zeros,
    /// as GL leaves them open.
    fn fragment_color(&mut self, exe: &Executable, location: usize, index: u32, numbers: u32)
        -> Option<()> {
        let program = &exe.linked;
        if index == 0 && program.outputs.is_empty() && numbers == texels::FLOATS {
            if program.writes_data {
                add!(self, "fgl_FragData[", location, "]");
            } else {
                add!(self, "fgl_FragColor");
            }
            return Some(());
        }
        let found = program.outputs.iter().filter(|one| one.index == index).find_map(|one| {
            let k = (location as u32).checked_sub(one.location)?;
            let name = format!("fg_{}", one.name);
            match &one.ty {
                Type::Array(made) => (k < made.1).then(|| (format!("{name}[{k}]"), &made.0)),
                ty => (k == 0).then_some((name, ty)),
            }
        });
        let given = |ty: &Type| match ty.base() {
            Some(Base::Uint) => texels::UNSIGNED,
            Some(Base::Int) => texels::SIGNED,
            _ => texels::FLOATS,
        };
        let found = found.filter(|one| numbers == texels::FLOATS || given(one.1) == numbers);
        let Some((name, ty)) = found else {
            add!(self, ["vec4f(0.)", "vec4u()", "vec4i()"][numbers as usize]);
            return Some(());
        };
        if numbers != texels::FLOATS {
            let n = ty.components();
            add!(self, ["", "vec4u(", "vec4i("][numbers as usize], &*name,
                [",0,0,1)", ",0,1)", ",1)", ")"][n - 1]);
            return Some(());
        }
        let n = ty.components();
        let float = !matches!(ty.base(), Some(Base::Int | Base::Uint));
        let cast = if float { "" } else { ["f32", "vec2f", "vec3f", "vec4f"][n - 1] };
        add!(self, if n == 4 { "" } else { "vec4f(" }, cast, "(", &*name, ")",
            [",0.,0.,1.)", ",0.,1.)", ",1.)", ""][n - 1]);
        Some(())
    }
}
