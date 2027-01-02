/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The instructions that read textures, and what is asked of a texture or of the rasterizer.
//!
//! A one-dimensional texture is kept as one of two dimensions a row high, as WebGPU's has one
//! level and no layers; it is read at the middle of that row, or at row zero by an address.
use crate::dxbc::Stage;
use crate::ir::*;
use crate::shader::*;
use crate::sm4::{file, op::*, Instruction, Operand};
use crate::translate::{name_of, Shaped, Translator};
use alloc::format;
use alloc::vec::Vec;

/// What a sample is made with beside the texture: where, by which sampler, and the level that
/// sampler adds. WebGPU's samplers add none.
struct Sampling {
    texture: Texture,
    name: Id,
    sampler: Id,
    shaped: Shaped,
    bias: Option<Id>,
}

impl Translator<'_, '_> {
    fn texture(&self, slot: u32) -> Option<(usize, Texture)> {
        let shader = self.shader.borrow();
        let at = shader.textures.iter().position(|texture| texture.slot == slot)?;
        Some((at, shader.textures[at]))
    }
    /// The texture an operand names, as far as it is declared.
    pub fn texture_of(&self, operand: &Operand) -> Option<(usize, Texture)> {
        self.texture(self.program.number(operand))
    }

    /// An immediate offset, as wide as the coordinate it is added to.
    fn texel_offset(&self, offset: [i32; 3], width: u8, row: bool) -> Id {
        let ir = &self.ir;
        let [x, y, z] = offset.map(|one| ir.int(one));
        match (width, row) {
            (3, _) => ir.make(I3, &[x, y, z]),
            (_, true) => ir.make(I2, &[x, ir.int(0)]),
            _ => ir.make(I2, &[x, y]),
        }
    }

    /// A coordinate, or an address in texels, sized to a texture.
    fn shape(&self, texture: &Texture, from: Id, whole: bool) -> Option<Shaped> {
        use dimension::*;
        let ir = &self.ir;
        let row = || {
            let x = ir.lane(from, 0);
            if whole { ir.make(I2, &[x, ir.int(0)]) } else { ir.make(F2, &[x, ir.float(0.5)]) }
        };
        let (at, layer, width, row) = match texture.dimension {
            TEXTURE1D => (row(), None, 2, true),
            TEXTURE2D | TEXTURE2DMS => (ir.lanes(from, 2), None, 2, false),
            TEXTURE3D | TEXTURECUBE => (ir.lanes(from, 3), None, 3, false),
            TEXTURE1DARRAY => (row(), Some(1), 2, true),
            TEXTURE2DARRAY | TEXTURE2DMSARRAY => (ir.lanes(from, 2), Some(2), 2, false),
            TEXTURECUBEARRAY => (ir.lanes(from, 3), Some(3), 3, false),
            _ => return None,
        };
        Some(Shaped { at, layer: layer.map(|lane| ir.lane(from, lane)), width, row, offset: None })
    }

    /// A depth texture's one float as the four Direct3D answers of a view of one channel.
    fn of_depth(&self, texture: &Texture, read: Id) -> Id {
        if !texture.depth {
            return read;
        }
        let ir = &self.ir;
        ir.make(F4, &[read, ir.float(0.0), ir.float(0.0), ir.float(1.0)])
    }

    /// What was read, as a register holds it: in the order the texture's operand has, its bits.
    fn sampled(&self, texture: &Texture, operand: &Operand, read: Id) -> Id {
        let ir = &self.ir;
        let read = if texture.stencil {
            let green = ir.lane(ir.whole(read), 0);
            ir.make(U4, &[ir.uint(0), green, ir.uint(0), ir.uint(1)])
        } else {
            read
        };
        let ordered = ir.swizzle(ir.whole(read), operand.order);
        if texture.returned == returned::UINT { ordered } else { ir.cast(U4, ordered) }
    }

    /// The level a sampler adds to every sample, zero for none.
    fn bias(&self, sampler: &Operand) -> Option<Id> {
        of_slot(&self.options.biases, self.program.number(sampler))
            .filter(|bits| f32::from_bits(*bits) != 0.0 && !f32::from_bits(*bits).is_nan())
            .map(|bits| self.ir.node(Node::FloatBits(bits)))
    }

    /// A read through a sampler, its operands at `resource` and after.
    fn through(&self, instruction: &Instruction, resource: usize,
        call: impl FnOnce(&Sampling) -> Id)
    {
        let ir = &self.ir;
        let coordinate = self.program.operand(instruction, 1);
        let operand = self.program.operand(instruction, resource);
        let sampler = self.program.operand(instruction, resource + 1);
        let found = self.texture_of(&operand).and_then(|(at, texture)| {
            let shaped = self.shape(&texture, self.f(&coordinate), false)?;
            self.shader.borrow_mut().textures[at].sampled = true;
            Some((texture, shaped))
        });
        let Some((texture, mut shaped)) = found else {
            self.unsupported(format!("{} on an undeclared or unsupported texture",
                name_of(instruction.opcode)));
            return;
        };
        let cube = matches!(texture.dimension, dimension::TEXTURECUBE
            | dimension::TEXTURECUBEARRAY);
        shaped.offset = instruction.offset.filter(|_| !cube)
            .map(|offset| self.texel_offset(offset, shaped.width, shaped.row));
        shaped.layer = shaped.layer.map(|layer| ir.make(I1, &[layer]));
        let slot = self.program.number(&sampler);
        // WebGPU reads depths and integers through no filtering sampler.
        if texture.depth || matches!(texture.returned, returned::UINT | returned::SINT) {
            let mut shader = self.shader.borrow_mut();
            if let Some(one) = shader.samplers.iter_mut()
                .find(|one| one.slot == slot).filter(|one| !one.comparison)
            {
                one.non_filtering = true;
            }
        }
        let read = call(&Sampling {
            texture,
            name: ir.var(Var::Texture, texture.slot),
            sampler: ir.var(Var::Sampler, slot),
            shaped,
            bias: self.bias(&sampler),
        });
        let dest = self.program.operand(instruction, 0);
        self.store(&dest, self.sampled(&texture, &operand, read));
    }

    /// The call itself: what is given past the layer stands before the offset.
    fn sampling(&self, func: Func, one: &Sampling, more: &[Id]) -> Id {
        let mut args: Vec<Id> = [one.name, one.sampler, one.shaped.at].into();
        args.extend(one.shaped.layer);
        args.extend_from_slice(more);
        args.extend(one.shaped.offset);
        self.ir.call(func, F4, &args)
    }

    /// Whether the stage has slopes to choose a level by; said where it has none.
    fn sloped(&self, what: &str) -> bool {
        if self.stage != Stage::Pixel {
            self.unsupported(format!("{what} outside a pixel shader"));
        }
        self.stage == Stage::Pixel
    }

    /// A first lane with a sampler's level added.
    fn level(&self, value: Id, bias: Option<Id>) -> Id {
        bias.map_or(value, |bias| self.ir.binary(Binary::Add, value, bias))
    }

    pub fn sample(&self, instruction: &Instruction) {
        if !self.sloped("sample") {
            return;
        }
        self.through(instruction, 2, |one| match one.bias.filter(|_| !one.texture.depth) {
            Some(bias) => self.sampling(Func::SampleBias, one, &[bias]),
            None => self.of_depth(&one.texture, self.sampling(Func::Sample, one, &[])),
        });
    }

    pub fn sample_level(&self, instruction: &Instruction) {
        let ir = &self.ir;
        self.through(instruction, 2, |one| {
            let level = ir.lane(self.f(&self.program.operand(instruction, 4)), 0);
            let level = self.level(level, one.bias);
            // A depth texture's level is a whole number.
            let level = if one.texture.depth {
                ir.make(I1, &[ir.call(Func::Round, F1, &[level])])
            } else {
                level
            };
            self.of_depth(&one.texture, self.sampling(Func::SampleLevel, one, &[level]))
        });
    }

    pub fn sample_bias(&self, instruction: &Instruction) {
        if !self.sloped("sample_b") {
            return;
        }
        self.through(instruction, 2, |one| {
            if one.texture.depth {
                return self.of_depth(&one.texture, self.sampling(Func::Sample, one, &[]));
            }
            let bias = self.ir.lane(self.f(&self.program.operand(instruction, 4)), 0);
            self.sampling(Func::SampleBias, one, &[self.level(bias, one.bias)])
        });
    }

    pub fn sample_gradients(&self, instruction: &Instruction) {
        let ir = &self.ir;
        self.through(instruction, 2, |one| {
            // A depth texture has no sample with gradients: it is read at its top level.
            if one.texture.depth {
                let read = self.sampling(Func::SampleLevel, one, &[ir.int(0)]);
                return self.of_depth(&one.texture, read);
            }
            let gradients = [4, 5].map(|at| {
                let operand = self.program.operand(instruction, at);
                let slope = if one.shaped.row {
                    ir.make(F2, &[ir.lane(self.f(&operand), 0), ir.float(0.0)])
                } else {
                    self.floats(&operand, one.shaped.width)
                };
                // A level of b more is gradients 2^b as long.
                one.bias.map_or(slope, |bias| {
                    ir.binary(Binary::Multiply, slope, ir.call(Func::Exp2, F1, &[bias]))
                })
            });
            self.sampling(Func::SampleGrad, one, &gradients)
        });
    }

    pub fn sample_compare(&self, instruction: &Instruction) {
        let ir = &self.ir;
        self.compares(&self.program.operand(instruction, 2));
        let top = instruction.opcode == SAMPLE_C_LZ;
        if !top && !self.sloped("sample_c") {
            return;
        }
        // It answers one float, which the texture's order picks among four of.
        self.through(instruction, 2, |one| {
            let reference = ir.lane(self.f(&self.program.operand(instruction, 4)), 0);
            let func = if top { Func::SampleCompareLevel } else { Func::SampleCompare };
            ir.make(F4, &[self.sampling(func, one, &[reference])])
        });
    }

    fn compares(&self, resource: &Operand) {
        if let Some((at, _)) = self.texture_of(resource) {
            self.shader.borrow_mut().textures[at].comparison = true;
        }
    }

    /// The four texels about a coordinate, in the order WGSL and Direct3D agree on.
    pub fn gather(&self, instruction: &Instruction) {
        let ir = &self.ir;
        // The `po` forms take a register's offset after the address, the `c` forms a reference
        // after the sampler.
        let moved = matches!(instruction.opcode, GATHER4_PO | GATHER4_PO_C);
        let compared = matches!(instruction.opcode, GATHER4_C | GATHER4_PO_C);
        let resource = if moved { 3 } else { 2 };
        let operand = self.program.operand(instruction, resource);
        let found = self.texture_of(&operand);
        if found.is_some_and(|(_, texture)| {
            matches!(texture.dimension, dimension::TEXTURE1D | dimension::TEXTURE1DARRAY
                | dimension::TEXTURE3D)
        }) {
            self.unsupported(format!("{} on a one- or three-dimensional texture",
                name_of(instruction.opcode)));
            return;
        }
        if compared {
            self.compares(&operand);
        }
        // WGSL's offset is a constant: a register's moves the address by that many texels of level
        // 0, which a gather reads.
        let shift = moved.then(|| {
            let shift = self.held();
            if let Some((_, texture)) = found {
                let by = ir.lanes(self.i(&self.program.operand(instruction, 2)), 2);
                let size = ir.call(Func::TextureSize, U2,
                    &[ir.var(Var::Texture, texture.slot), ir.int(0)]);
                let size = ir.make(F2, &[ir.lanes(size, 2)]);
                ir.emit(Statement::Let(shift,
                    ir.binary(Binary::Divide, ir.make(F2, &[by]), size)));
            }
            shift
        });
        let channel = self.program.operand(instruction, resource + 1).order & 3;
        let reference = compared
            .then(|| ir.lane(self.f(&self.program.operand(instruction, resource + 2)), 0));
        self.through(instruction, resource, |one| {
            let at = shift.map_or(one.shaped.at, |by| ir.group(Binary::Add, one.shaped.at, by));
            let mut args = Vec::new();
            // A depth texture has one channel, which is not named.
            if reference.is_none() && !one.texture.depth {
                args.push(ir.int(channel as i32));
            }
            args.extend([one.name, one.sampler, at]);
            args.extend(one.shaped.layer);
            args.extend(reference);
            args.extend(one.shaped.offset);
            let func = if compared { Func::GatherCompare } else { Func::Gather };
            ir.call(func, F4, &args)
        });
    }

    /// A texel by its address. One past the level, the layers or the levels reads zero in
    /// Direct3D; WebGPU answers any texel or zero.
    pub fn load_texel(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [dest, address, resource] =
            core::array::from_fn(|at| self.program.operand(instruction, at));
        let by_sample = instruction.opcode == LD_MS;
        let sample = self.program.operands_of(instruction).get(3).filter(|_| by_sample);
        let found = self.texture_of(&resource).map(|(_, texture)| texture);
        if let Some(texture) = found.filter(|one| one.dimension == dimension::BUFFER && !by_sample)
        {
            let at = ir.lane(self.u(&address), 0);
            let element = ir.call(Func::LoadElement, U4, &[ir.var(Var::Texture, texture.slot), at]);
            self.store(&dest, ir.swizzle(ir.whole(element), resource.order));
            return;
        }
        let shaped = found
            .and_then(|texture| Some((texture, self.shape(&texture, self.i(&address), true)?)))
            .filter(|(one, _)| !matches!(one.dimension, dimension::TEXTURECUBE
                | dimension::TEXTURECUBEARRAY));
        let Some((texture, shaped)) = shaped else {
            self.unsupported(format!("{} on an undeclared or unsupported texture",
                name_of(instruction.opcode)));
            return;
        };
        let name = ir.var(Var::Texture, texture.slot);
        if texture.multisampled {
            let sample = sample.map_or_else(|| ir.int(0), |one| ir.lane(self.i(one), 0));
            let read = ir.call(Func::TextureLoad, F4, &[name, shaped.at, sample]);
            self.store(&dest, self.sampled(&texture, &resource, read));
            return;
        }
        // A multisampled view here is of a texture of one sample: it has one level, and its other
        // samples read as zero, as one out of range does.
        let samples = matches!(texture.dimension, dimension::TEXTURE2DMS
            | dimension::TEXTURE2DMSARRAY);
        let [at, level] = [self.held(), self.held()];
        // An immediate offset moves the texel before it is looked for.
        let moved = instruction.offset.map_or(shaped.at, |offset| {
            ir.binary(Binary::Add, shaped.at, self.texel_offset(offset, shaped.width, shaped.row))
        });
        ir.emit(Statement::Let(at, moved));
        let of_level = if samples { ir.int(0) } else { ir.lane(self.i(&address), 3) };
        ir.emit(Statement::Let(level, of_level));
        let layer = shaped.layer.map(|layer| self.hold(layer));
        let below = |a, func, args: &[Id]| {
            ir.binary(Binary::Less, ir.make(U1, &[a]), ir.call(func, U1, args))
        };
        let size = ir.call(Func::TextureSize, U2, &[name, ir.make(U1, &[level])]);
        let within = ir.binary(Binary::Less, ir.make(ty(Base::Uint, shaped.width), &[at]), size);
        let mut inside = ir.binary(Binary::Both, below(level, Func::TextureLevels, &[name]),
            ir.call(Func::All, ty(Base::Bool, 1), &[within]));
        if let Some(layer) = layer {
            inside = ir.binary(Binary::Both, inside, below(layer, Func::TextureLayers, &[name]));
        }
        let mut args: Vec<Id> = [name, at].into();
        args.extend(layer);
        args.push(level);
        let read = self.of_depth(&texture, ir.call(Func::TextureLoad, F4, &args));
        let kept = ir.call(Func::Select, U4,
            &[self.all(0), self.sampled(&texture, &resource, read), inside]);
        self.store(&dest, sample.map_or(kept, |sample| {
            let other = ir.binary(Binary::NotEqual, ir.lane(self.u(sample), 0), ir.uint(0));
            ir.call(Func::Select, U4, &[kept, self.all(0), other])
        }));
    }

    /// The level a sample would read, which WGSL has no question for: log2 of the longer of the
    /// two footprints on the screen in texels of level 0, and the sampler's bias. x is held to the
    /// texture's levels, y is not; the sampler's own limits are not seen here.
    pub fn level_of_detail(&self, instruction: &Instruction) {
        use dimension::*;
        let ir = &self.ir;
        if !self.sloped("lod") {
            return;
        }
        let [dest, coordinate, resource, sampler] =
            core::array::from_fn(|at| self.program.operand(instruction, at));
        let found = self.texture_of(&resource).map(|(_, texture)| texture).filter(|one| {
            !one.multisampled && !matches!(one.dimension, BUFFER | TEXTURE2DMS | TEXTURE2DMSARRAY)
        });
        let Some(texture) = found else {
            self.unsupported("lod on an undeclared or unsupported texture");
            return;
        };
        let name = ir.var(Var::Texture, texture.slot);
        let at = self.hold(self.f(&coordinate));
        let size = ir.call(Func::TextureSize, U2, &[name, ir.int(0)]);
        let width = || ir.make(F1, &[ir.lane(size, 0)]);
        let footprint = |slope| match texture.dimension {
            TEXTURE1D | TEXTURE1DARRAY => {
                let slope = ir.call(slope, F1, &[ir.lane(at, 0)]);
                ir.make(F2, &[ir.binary(Binary::Multiply, slope, width()), ir.float(0.0)])
            }
            TEXTURE2D | TEXTURE2DARRAY => ir.binary(Binary::Multiply,
                ir.call(slope, F2, &[ir.lanes(at, 2)]), ir.make(F2, &[size])),
            TEXTURE3D => ir.binary(Binary::Multiply,
                ir.call(slope, F3, &[ir.lanes(at, 3)]), ir.make(F3, &[size])),
            // A cube's face spans [-1, 1] of the minor axes over the major one: half the face's
            // size a unit.
            _ => {
                self.need("cubeFaceSlope");
                let moved = ir.call(slope, F3, &[ir.lanes(at, 3)]);
                let slope = ir.call(Func::CubeFaceSlope, F2, &[ir.lanes(at, 3), moved]);
                ir.binary(Binary::Multiply, slope,
                    ir.group(Binary::Multiply, ir.float(0.5), width()))
            }
        };
        let [dx, dy] = [self.held(), self.held()];
        ir.emit(Statement::Let(dx, footprint(Func::SlopeX)));
        ir.emit(Statement::Let(dy, footprint(Func::SlopeY)));
        let longer = ir.call(Func::Max, F1,
            &[ir.call(Func::Dot, F1, &[dx, dx]), ir.call(Func::Dot, F1, &[dy, dy])]);
        let level = ir.binary(Binary::Multiply, ir.float(0.5),
            ir.call(Func::Log2, F1, &[longer]));
        let level = self.hold(self.level(level, self.bias(&sampler)));
        let last = ir.make(F1, &[ir.binary(Binary::Subtract,
            ir.call(Func::TextureLevels, U1, &[name]), ir.uint(1))]);
        let held = ir.call(Func::Clamp, F1, &[level, ir.float(0.0), last]);
        let both = ir.make(F4, &[held, level, ir.float(0.0), ir.float(0.0)]);
        self.store(&dest, ir.swizzle(ir.cast(U4, both), resource.order));
    }

    /// An input at another point of the pixel. WGSL interpolates one only where it is declared, so
    /// it is carried there along its slopes. A pixel drawn whole has its centroid at its centre.
    pub fn evaluate(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [dest, input] = core::array::from_fn(|at| self.program.operand(instruction, at));
        if !self.sloped(&name_of(instruction.opcode)) {
            return;
        }
        if instruction.opcode == EVAL_CENTROID {
            self.store(&dest, if instruction.saturate {
                self.of_float(self.f(&input), true)
            } else {
                self.moved(&input)
            });
            return;
        }
        let [value, offset] = [self.held(), self.held()];
        let at = self.program.operand(instruction, 2);
        ir.emit(Statement::Let(value, self.f(&input)));
        ir.emit(Statement::Let(offset, if instruction.opcode == EVAL_SAMPLE_INDEX {
            self.shader.borrow_mut().raster_samples = true;
            self.need("samplePosition");
            ir.call(Func::SamplePosition, F2,
                &[ir.one(Var::RasterSamples), ir.lane(self.u(&at), 0)])
        } else {
            // Two signed sixteenths of a pixel, in the low four bits of x and y.
            let high = || ir.make(U2, &[ir.uint(28)]);
            let raised = ir.group(Binary::ShiftLeft, ir.lanes(self.i(&at), 2), high());
            let sixteenths = ir.make(F2, &[ir.binary(Binary::ShiftRight, raised, high())]);
            ir.binary(Binary::Divide, sixteenths, ir.float(16.0))
        }));
        let along = |from, slope, lane| ir.binary(Binary::Add, from,
            ir.binary(Binary::Multiply, ir.call(slope, F4, &[value]), ir.lane(offset, lane)));
        let moved = along(along(value, Func::SlopeX, 0), Func::SlopeY, 1);
        self.store(&dest, self.of_float(moved, instruction.saturate));
    }

    /// How many samples the rasterizer or a texture has, or where one of them is.
    pub fn sample_facts(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [dest, resource] = core::array::from_fn(|at| self.program.operand(instruction, at));
        let count = if resource.file == file::RASTERIZER {
            self.shader.borrow_mut().raster_samples = true;
            ir.one(Var::RasterSamples)
        } else {
            match self.texture_of(&resource) {
                None => ir.uint(0),
                Some((_, texture)) if texture.multisampled => ir.call(Func::TextureSamples, U1,
                    &[ir.var(Var::Texture, texture.slot)]),
                Some(_) => ir.uint(1),
            }
        };
        let zero = ir.uint(0);
        let value = if instruction.opcode == SAMPLE_INFO {
            let count = if instruction.control & 1 != 0 {
                count
            } else {
                ir.cast(U1, ir.make(F1, &[count]))
            };
            ir.make(U4, &[count, zero, zero, zero])
        } else {
            self.need("samplePosition");
            let index = ir.lane(self.u(&self.program.operand(instruction, 2)), 0);
            let place = ir.call(Func::SamplePosition, F2, &[count, index]);
            ir.cast(U4, ir.make(F4, &[place, ir.float(0.0), ir.float(0.0)]))
        };
        self.store(&dest, ir.swizzle(value, resource.order));
    }

    /// A level's sizes, the layers and the count of levels. A level past the last has sizes of
    /// zero; the rest is still the texture's.
    pub fn resource_size(&self, instruction: &Instruction) {
        use dimension::*;
        let ir = &self.ir;
        let [dest, level, resource] =
            core::array::from_fn(|at| self.program.operand(instruction, at));
        let wanted = ir.lane(self.u(&level), 0);
        let size = self.held();
        // A view written through has one level and is measured without naming it, as a multisampled
        // texture is.
        let (name, dimension, single) = if resource.file == file::UNORDERED_ACCESS_VIEW {
            let slot = resource.number().unwrap_or(u32::MAX);
            let shader = self.shader.borrow();
            let dimension = shader.uavs.iter().find(|one| one.slot == slot)
                .map_or(0, |one| one.dimension);
            (ir.var(Var::Uav, slot), dimension, true)
        } else {
            match self.texture_of(&resource) {
                Some((_, one)) =>
                    (ir.var(Var::Texture, one.slot), one.dimension, one.multisampled),
                None => (0, 0, false),
            }
        };
        let (sizes, layered) = match dimension {
            TEXTURE1D => (1, false),
            TEXTURE1DARRAY => (1, true),
            TEXTURE2D | TEXTURE2DMS | TEXTURECUBE => (2, false),
            TEXTURE2DARRAY | TEXTURE2DMSARRAY | TEXTURECUBEARRAY => (2, true),
            TEXTURE3D => (3, false),
            _ => {
                self.unsupported("resinfo on an undeclared or unsupported texture");
                return;
            }
        };
        let levels = if single {
            ir.uint(1)
        } else {
            ir.call(Func::TextureLevels, U1, &[name])
        };
        let measured = if single {
            ir.call(Func::TextureSize, U2, &[name])
        } else {
            let last = ir.binary(Binary::Subtract, levels, ir.uint(1));
            ir.call(Func::TextureSize, U2, &[name, ir.call(Func::Min, U1, &[wanted, last])])
        };
        ir.emit(Statement::Let(size, measured));
        let mut lanes: Vec<Id> = (0..sizes).map(|lane| ir.call(Func::Select, U1,
            &[ir.uint(0), ir.lane(size, lane), ir.binary(Binary::Less, wanted, levels)]))
            .collect();
        if layered {
            lanes.push(ir.call(Func::TextureLayers, U1, &[name]));
        }
        lanes.resize_with(3, || ir.uint(0));
        lanes.push(levels);
        let mode = instruction.control & 3;
        let value = if mode == 2 {
            ir.make(U4, &lanes)
        } else {
            // The reciprocal form answers one over each size, and zero where there is none.
            let floats: Vec<Id> = lanes.iter().enumerate().map(|(lane, &value)| {
                let float = ir.make(F1, &[value]);
                if mode != 1 || lane >= sizes as usize {
                    return float;
                }
                ir.call(Func::Select, F1, &[ir.float(0.0),
                    ir.binary(Binary::Divide, ir.float(1.0), float),
                    ir.binary(Binary::NotEqual, value, ir.uint(0))])
            }).collect();
            ir.cast(U4, ir.make(F4, &floats))
        };
        self.store(&dest, ir.swizzle(ir.whole(value), resource.order));
    }
}
