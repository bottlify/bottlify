/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The regular shader generator provides vertex fetch, clip correction,
// alpha testing, framebuffer outputs and the draw's uniform gather table.
impl Shader<'_> {
    fn glsl_steps(&mut self, stage: usize, range: core::ops::Range<usize>, offset: usize) -> Option<()> {
        use glsl::syntax::*;
        let s = self.state;
        let exe = glsl::active(s)?;
        let unit = exe.unit(stage);
        let map = &exe.map[stage];
        let parts = ["", ".x", ".xy", ".xyz", ""];
        let scalar = ["f32", "i32", "u32", "bool"];
        let vector_name = ["f", "i", "u"];
        for i in range {
            let v = unit.code[i];
            let t = v.ty.stored();
            if t.base >= IMAGE {
                continue;
            }
            let source = v.args[0] as usize;
            let [a, b, _, _] = v.args.map(|n| offset + n as usize);
            let d = v.data as usize;
            if v.op == DISCARD {
                add!(self, "if (g", a, ") { discard; }\n");
                continue;
            }
            if v.op == SUBROUTINE_CALL {
                let (first, last) = unit.body(exe.implementation(stage, d)?);
                // Templates cannot call other subroutines. Give each invocation
                // its own temporary ids, including the optional argument.
                let base = i * unit.code.len();
                if v.count != 0 {
                    add!(self, "let g", base + first, "=g", a, ";\n");
                }
                self.glsl_steps(stage, first + v.count as usize..last + 1, base)?;
                add!(self, "let g", i, "=g", base + last, ";\n");
                continue;
            }
            add!(self, "let g", offset + i, "=");
            match v.op {
                NUMBER => {
                    if t.base == BOOL {
                        add!(self, if d == 0 { "false" } else { "true" });
                    } else {
                        add!(self, "bitcast<", scalar[t.base as usize], ">(", d, "u)");
                    }
                }
                DRAW_PARAMETER => {
                    let points = self.state[PIPE + 7] & 8 != 0;
                    if d == 0 {
                        add!(
                            self,
                            if points {
                                "i32(v.instance)+"
                            } else {
                                "i32(corner)+"
                            }
                        );
                    } else if d == 4 && !points {
                        add!(self, "i32(v.instance)+");
                    }
                    add!(self, "bitcast<vec4i>(");
                    if d == 4 {
                        self.uniform(instances::ORDINAL, 0)?;
                    } else {
                        self.uniform(instances::IDS, 1)?;
                    }
                    add!(self, ").", ["x", "y", "z", "w", "x"][d]);
                }
                POSITION => self.attr(0)?,
                TRANSFORM => self.matrix(MVP)?,
                COLOR_IN if stage == 0 => self.attr(3)?,
                COLOR_IN => add!(self, "v.color"),
                TEXCOORD if stage == 0 => self.attr(8 + d)?,
                TEXCOORD => add!(self, "v.t", d),
                READ => {
                    let sym = unit.names[d & 255];
                    let index = map[d & 255];
                    let swizzle = parts[t.rows as usize];
                    match sym.kind {
                        ATTRIB => {
                            let size = self.state[ATTR + index * 8 + 3];
                            match size {
                                0 => self.uniform(vao::CURRENT_BASE + index * 4, 1)?,
                                2 => add!(self, "vec4f(v.a", index, ",0.,1.)"),
                                3 => add!(self, "vec4f(v.a", index, ",1.)"),
                                4 => add!(self, "v.a", index),
                                _ => return None,
                            }
                            add!(self, swizzle);
                        }
                        IN => add!(self, "v.t", index, swizzle),
                        UNIFORM | MEMBER => {
                            let start = if sym.kind == MEMBER {
                                exe.read_slots[stage][i] as usize
                            } else {
                                index + t.cols as usize * (d >> 8)
                            };
                            let cols = t.cols as usize;
                            let rows = t.rows as usize;
                            if cols > 1 {
                                add!(self, "mat", cols, "x", rows, "f(");
                            }
                            if t.base != FLOAT {
                                let base = if t.base == BOOL { INT } else { t.base } as usize;
                                add!(self, "bitcast<");
                                if rows > 1 {
                                    add!(self, "vec", rows, vector_name[base]);
                                } else {
                                    add!(self, scalar[base]);
                                }
                                add!(self, ">(");
                            }
                            for c in 0..cols {
                                if c != 0 {
                                    add!(self, ",");
                                }
                                self.uniform(glsl::START + 4 * (start + c), 1)?;
                                add!(self, swizzle);
                            }
                            if cols > 1 || t.base != FLOAT {
                                add!(self, ")");
                            }
                            if t.base == BOOL {
                                if rows == 1 {
                                    add!(self, "!=0i");
                                } else {
                                    add!(self, "!=vec", rows, "i(0)");
                                }
                            }
                        }
                        _ => return None,
                    }
                }
                SUBSCRIPT => add!(self, "g", a, "[", d, "]"),
                MASK => {
                    add!(self, "g", a, ".");
                    for lane in 0..t.rows {
                        add!(self, ["x", "y", "z", "w"][(d >> (lane * 2)) & 3]);
                    }
                }
                NEG => add!(self, "-g", a),
                AND => add!(self, "g", a, "&&g", b),
                COMPARE => {
                    let vector = unit.code[source].ty.rows > 1;
                    if vector {
                        add!(self, if d == 0 { "all(" } else { "any(" });
                    }
                    add!(self, "g", a, RELATIONS[d], "g", b);
                    if vector {
                        add!(self, ")");
                    }
                }
                MAKE if t.base < BOOL && unit.code[source].ty.base == BOOL => {
                    add!(
                        self,
                        "select(",
                        ["0.,1.", "0i,1i", "0u,1u"][t.base as usize],
                        ",g",
                        a,
                        ")"
                    );
                }
                b'+' | b'-' | b'*' | b'/' => {
                    let op = match v.op {
                        b'+' => "+",
                        b'-' => "-",
                        b'*' => "*",
                        _ => "/",
                    };
                    add!(self, "g", a, op, "g", b);
                }
                SAMPLE => {
                    let src = unit.code[source];
                    let logical = exe.data[4 * map[src.data as usize]] as usize;
                    let k = exe.sampler_slot(logical)?;
                    self.texture(k, logical, src.ty.base == CUBE_MAP)?;
                    add!(self, "textureSample(t", k, ",s", k, ",g", b, ")");
                    self.sampled(k)?;
                }
                op => {
                    if op == MAKE {
                        if t.rows == 1 {
                            add!(self, scalar[t.base as usize]);
                        } else {
                            add!(
                                self,
                                "vec",
                                t.rows as usize,
                                "<",
                                scalar[t.base as usize],
                                ">"
                            );
                        }
                    } else {
                        add!(
                            self,
                            match op {
                                SELECT => "select",
                                DOT => "dot",
                                NORM => "normalize",
                                MIX => "mix",
                                CLAMP => "clamp",
                                _ => return None,
                            }
                        );
                    }
                    add!(self, "(");
                    for (n, &id) in v.args[..v.count as usize].iter().enumerate() {
                        if n > 0 {
                            add!(self, ",");
                        }
                        let convert =
                            op == MAKE && t.rows != 1 && unit.code[id as usize].ty.base != t.base;
                        if convert {
                            add!(self, scalar[t.base as usize], "(");
                        }
                        add!(self, "g", offset + id as usize);
                        if convert {
                            add!(self, ")");
                        }
                    }
                    add!(self, ")");
                }
            }
            add!(self, ";\n");
        }
        Some(())
    }
    fn glsl_step(&mut self, stage: usize) -> Option<()> {
        use glsl::syntax::*;
        let exe = glsl::active(self.state)?;
        let unit = exe.unit(stage);
        let map = &exe.map[stage];
        self.glsl_steps(stage, unit.main..unit.end, 0)?;
        if stage == 0 {
            add!(self, "o.position=g", unit.result as usize, ";");
            if unit.color != 0 {
                add!(self, "o.color=g", unit.color as usize, ";");
            }
            for (k, &id) in unit.uv.iter().enumerate() {
                if id != 0 {
                    add!(self, "o.t", k, "=g", id as usize, ";");
                }
            }
            for (i, symbol) in unit.symbols().iter().enumerate() {
                if symbol.kind != OUT || symbol.assigned == 0 {
                    continue;
                }
                add!(self, "o.t", map[i], "=");
                let id = symbol.assigned as usize;
                match symbol.ty.rows {
                    1 => add!(self, "vec4f(g", id, ",0.,0.,0.)"),
                    2 => add!(self, "vec4f(g", id, ",0.,0.)"),
                    3 => add!(self, "vec4f(g", id, ",0.)"),
                    _ => add!(self, "g", id),
                }
                add!(self, ";");
            }
        } else if unit.result == 0 {
            add!(self, "col=");
            self.fragment_color(exe, 0)?;
            add!(self, ";");
        } else {
            add!(self, "col=g", unit.result as usize, ";");
        }
        Some(())
    }

    fn fragment_color(&mut self, exe: &glsl::Executable, location: usize) -> Option<()> {
        use glsl::syntax::*;
        let Some((ty, id)) = exe.fragment_value(location) else {
            add!(self, "vec4f(0.)");
            return Some(());
        };
        // Live render targets are floating point or normalized. Widen short
        // values with zero colour components and opaque alpha.
        if ty.rows < 4 {
            add!(self, "vec4f(");
        }
        let cast = ["", "f32(", "vec2f(", "vec3f(", "vec4f("][ty.rows as usize];
        if id == 0 {
            add!(self, cast, "0.)");
        } else if ty.base != FLOAT {
            add!(self, cast, "g", id as usize, ")");
        } else {
            add!(self, "g", id as usize);
        }
        match ty.rows {
            1 => add!(self, ",0.,0.,1.)"),
            2 => add!(self, ",0.,1.)"),
            3 => add!(self, ",1.)"),
            _ => (),
        }
        Some(())
    }
}
