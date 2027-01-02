/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The rules of GLSL's meaning (sections 4 to 6) over `tree`, which they make a `Shader`: this
//! file has the declarations and the statements, `expressions` what has a value, `qualifiers`
//! the layouts. What an expression may be is its version's; the first error ends the check.

use super::builtins::{self, limits, Role};
use super::layout::{self, Packing};
use super::prelude::*;
use super::preprocess::Pos;
use super::qualifiers::{What, MATRIX_ORDERS, PACKINGS};
use super::shader::*;
use super::tree::{self, Decl, Direction, Spec, StmtKind, TypeSpec};
use super::types::*;
use super::versions::{Feature, Language, Stage};
use super::Result;
use alloc::collections::BTreeMap;

/// What a name names in a scope.
#[derive(Clone)]
pub enum Entry {
    Variable(SymbolId),
    Struct(Type),
    Functions(Vec<FunctionId>),
}

pub struct Checker {
    pub shader: Shader,
    pub language: Language,
    pub stage: Stage,
    /// From 1.30.
    pub modern: bool,
    scopes: Vec<BTreeMap<Rc<str>, Entry>>,
    pub current: Option<FunctionId>,
    next_id: u32,
    loops: u32,
    switches: u32,
    /// The control flow around a statement, and whether main has returned: barrier()'s rule.
    pub control: u32,
    pub returned: bool,
}

/// Where an error stands that is of no one place.
const NOWHERE: Pos = Pos { string: 0, line: 1 };

/// The input primitives of a geometry shader, with their vertices.
const GEOMETRY_INPUTS: [(&str, u32); 5] = [
    ("points", 1),
    ("lines", 2),
    ("lines_adjacency", 4),
    ("triangles", 3),
    ("triangles_adjacency", 6),
];

pub fn check(decls: &[Decl], stage: Stage, language: &Language) -> Result<Shader> {
    let modern = language.version >= 130;
    let early = matches!(stage, Stage::Vertex | Stage::Fragment);
    if !language.has_stage(stage) || !(modern || early) {
        fail!(NOWHERE, "a {} shader needs a later version of the language", stage.name());
    }
    let shader = Shader {
        stage,
        language: *language,
        symbols: Vec::new(),
        globals: Vec::new(),
        builtins: Vec::new(),
        functions: Vec::new(),
        structs: Vec::new(),
        init_uses: Vec::new(),
        init_calls: Vec::new(),
        blocks: Vec::new(),
        input: Layout::default(),
        output: Layout::default(),
        uniform: Layout::default(),
        buffer: Layout::default(),
        subroutine_types: Vec::new(),
    };
    let mut c = Checker {
        shader,
        language: *language,
        stage,
        modern,
        scopes: vec![BTreeMap::new()],
        current: None,
        next_id: 1,
        loops: 0,
        switches: 0,
        control: 0,
        returned: false,
    };
    for decl in decls {
        c.external(decl)?;
    }
    if modern && stage == Stage::Fragment {
        c.fragment_outputs()?;
    }
    Ok(c.shader)
}

impl Checker {
    pub fn symbol(&self, id: SymbolId) -> &Symbol {
        &self.shader.symbols[id]
    }

    pub fn lookup(&self, name: &str) -> Option<Entry> {
        self.scopes.iter().rev().find_map(|scope| scope.get(name)).cloned()
    }

    fn scope(&mut self) -> &mut BTreeMap<Rc<str>, Entry> {
        let last = self.scopes.len() - 1;
        &mut self.scopes[last]
    }

    fn take_id(&mut self) -> u32 {
        self.next_id += 1;
        self.next_id - 1
    }

    fn add(&mut self, name: &str, ty: Type, storage: Storage, at: Pos) -> SymbolId {
        let id = self.take_id();
        self.shader.symbols.push(Symbol {
            name: name.into(),
            ty,
            storage,
            id,
            global: !matches!(storage, Storage::Local | Storage::Param),
            at,
            direction: Direction::In,
            readonly: false,
            constant: None,
            builtin: None,
            invariant: false,
            precise: false,
            written: false,
            initializer: None,
            qualifiers: None,
            block: None,
            subroutine: None,
        });
        self.shader.symbols.len() - 1
    }

    /// A global by its name, in a scope that has none of it.
    fn add_global(&mut self, symbol: SymbolId) {
        let name = self.symbol(symbol).name.clone();
        self.scopes[0].insert(name, Entry::Variable(symbol));
        self.shader.globals.push(symbol);
    }

    pub fn note_use(&mut self, symbol: SymbolId) {
        if !self.symbol(symbol).global {
            return;
        }
        let uses = match self.current {
            Some(function) => &mut self.shader.functions[function].uses,
            None => &mut self.shader.init_uses,
        };
        if !uses.contains(&symbol) {
            uses.push(symbol);
        }
    }

    /// The vertices of a geometry shader's input primitive, once declared.
    fn input_vertices(&self) -> Option<u32> {
        self.shader.input.0.iter().find_map(|(name, _)| {
            GEOMETRY_INPUTS.iter().find(|one| *one.0 == **name).map(|one| one.1)
        })
    }

    /// The built-in variable a name names here; gl_in and gl_out sized by what the stage's
    /// layouts have declared so far.
    pub fn builtin(&mut self, name: &str) -> Option<SymbolId> {
        let found = builtins::builtin(self.stage, &self.language, name)?;
        let name = found.alias.unwrap_or(name);
        let symbols = &self.shader.symbols;
        let known = self.shader.builtins.iter().find(|&&id| &*symbols[id].name == name);
        if let Some(&known) = known {
            return Some(known);
        }
        let mut ty = found.ty;
        if let Type::Array(made) = &ty {
            let length = match (name, self.stage) {
                ("gl_in", Stage::Geometry) => self.input_vertices(),
                ("gl_out", Stage::TessControl) => self.shader.output.number("vertices"),
                _ => None,
            };
            if let Some(length) = length {
                ty = array(made.0.clone(), length);
            }
        }
        let constant = if name == "gl_WorkGroupSize" {
            let sizes = ["local_size_x", "local_size_y", "local_size_z"];
            Some(sizes.map(|k| self.shader.input.number(k).unwrap_or(1) as f64).to_vec())
        } else {
            found.value
        };
        let id = self.add(name, ty, Storage::Builtin, NOWHERE);
        let symbol = &mut self.shader.symbols[id];
        symbol.builtin = Some(found.role);
        symbol.constant = constant.map(Rc::from);
        self.shader.builtins.push(id);
        Some(id)
    }

    // Types.

    fn array_length(&mut self, dim: &tree::Expr) -> Result<u32> {
        let value = self.expr(dim)?;
        match &value.constant {
            Some(constant) if value.ty == INT || value.ty == UINT => {
                if constant[0] <= 0. {
                    fail!(dim.at, "array size must be greater than zero");
                }
                Ok(constant[0] as u32)
            }
            _ => fail!(dim.at, "array size must be a constant integer expression"),
        }
    }

    /// An element in array dimensions, outermost first; None is no size an array may have here.
    fn wrap(&mut self, element: Type, dims: &[&Option<tree::Expr>], at: Pos) -> Result<Type> {
        let mut ty = element;
        for dim in dims.iter().rev() {
            let Some(dim) = dim else { fail!(at, "an array type needs a size here") };
            ty = array(ty, self.array_length(dim)?);
        }
        Ok(ty)
    }

    /// A type without its array dimensions; a struct defined in place is declared.
    fn element(&mut self, spec: &TypeSpec) -> Result<Type> {
        let def = match &spec.kind {
            Spec::Basic(ty) => return Ok(ty.clone()),
            Spec::Named(name) => match self.lookup(name) {
                Some(Entry::Struct(ty)) => return Ok(ty),
                _ => fail!(spec.at.at, "'{name}' : undeclared type"),
            },
            Spec::Struct(def) => def,
        };
        let mut fields: Vec<Field> = Vec::new();
        for member in &def.members {
            let base = self.resolve(&member.ty)?;
            for one in &member.declarators {
                let tree::Name { text, at } = one.name;
                if fields.iter().any(|field| &*field.name == text) {
                    fail!(at, "'{text}' : redefinition of a struct member");
                }
                let nested = base.is_array() || one.arrays.len() > 1;
                if !one.arrays.is_empty()
                    && (one.arrays.iter().any(Option::is_none)
                        || (nested && !self.language.has(Feature::ArraysOfArrays)))
                {
                    fail!(
                        at,
                        "'{text}' : a struct member array needs a size and cannot be an array of \
                         arrays"
                    );
                }
                let ty = self.wrap(base.clone(), &refs(&one.arrays), at)?;
                if ty == Type::Void {
                    fail!(at, "'{text}' : a member cannot be void");
                }
                let leaf = ty.innermost();
                if self.modern && ty.holds_opaque() && !matches!(leaf, Type::Sampler(_)) {
                    fail!(at, "'{text}' : a struct member cannot be an {leaf}");
                }
                fields.push(Field { name: text.into(), ty });
            }
        }
        let id = self.take_id();
        let name: Rc<str> = match def.name {
            Some(name) => name.into(),
            None => format!("anon{id}").into(),
        };
        let made = Type::Struct(Rc::new(Struct { name: name.clone(), fields, id: id as i32 }));
        if def.name.is_some() {
            if self.scope().contains_key(&name) {
                fail!(spec.at.at, "'{name}' : redefinition");
            }
            self.scope().insert(name, Entry::Struct(made.clone()));
        }
        self.shader.structs.push(made.clone());
        Ok(made)
    }

    pub fn resolve(&mut self, spec: &TypeSpec) -> Result<Type> {
        let element = self.element(spec)?;
        self.wrap(element, &refs(&spec.arrays), spec.at.at)
    }

    /// The type a constructor's spec names, an unsized dimension taking its length from the
    /// arguments; those are checked first where an inner one takes its from the first's type.
    pub fn constructed(
        &mut self,
        spec: &TypeSpec,
        args: &[tree::Expr],
    ) -> Result<(Type, Vec<Expr>)> {
        if !matches!(spec.arrays.first(), Some(None)) {
            let ty = self.resolve(spec)?;
            return Ok((ty, self.exprs(args)?));
        }
        let inner = refs(&spec.arrays[1..]);
        let length = args.len() as u32;
        if inner.iter().any(|dim| dim.is_none()) {
            let args = self.exprs(args)?;
            let Some(first) = args.first() else {
                fail!(spec.at.at, "an array type needs a size here");
            };
            return Ok((array(first.ty.clone(), length), args));
        }
        let element = self.element(spec)?;
        let element = self.wrap(element, &inner, spec.at.at)?;
        Ok((array(element, length), self.exprs(args)?))
    }

    // Declarations.

    /// Checks a declaration of variables, and answers each local with its initializer: a
    /// global keeps its own.
    fn variables(
        &mut self,
        decl: &tree::Variables,
        global: bool,
    ) -> Result<Vec<(SymbolId, Option<Expr>)>> {
        let q = &decl.qualifiers;
        let at = decl.at;
        let storage = q.storage;
        let word = storage.map_or("", |storage| storage.text());
        use tree::Storage as S;
        if !global && !matches!(storage, None | Some(S::Const)) {
            fail!(at, "'{word}' : only allowed at global scope");
        }
        if !global
            && (!q.layout.is_empty()
                || q.interpolation.is_some()
                || q.centroid
                || q.sample
                || q.patch
                || q.memory.0 != 0
                || q.invariant)
        {
            fail!(at, "'{}' : not allowed on a local variable", q.at.text);
        }
        let stage = self.stage;
        if storage == Some(S::Attribute) && stage != Stage::Vertex {
            fail!(at, "'attribute' : supported in vertex shaders only");
        }
        if matches!(storage, Some(S::Attribute | S::Varying)) && !self.language.deprecated {
            let instead = if word == "attribute" { "in" } else { "in or out" };
            fail!(at, "'{word}' : not supported in the core profile; use '{instead}'");
        }
        if storage == Some(S::Varying) && !matches!(stage, Stage::Vertex | Stage::Fragment) {
            fail!(at, "'varying' : supported in vertex and fragment shaders only");
        }
        if storage == Some(S::Shared) && stage != Stage::Compute {
            fail!(at, "'shared' : supported in compute shaders only");
        }
        if storage == Some(S::Buffer) {
            fail!(at, "'buffer' : a buffer variable must be a member of a buffer block");
        }
        if q.subroutine.is_some() && storage == Some(S::Uniform) {
            return self.subroutine_uniform(decl);
        }
        let patched = (stage == Stage::TessControl && storage == Some(S::Out))
            || (stage == Stage::TessEvaluation && storage == Some(S::In));
        if q.patch && !patched {
            fail!(at, "'patch' : only a tessellation control output or evaluation input");
        }
        let interpolated = q.interpolation.map(|one| one.text()).or(if q.centroid {
            Some("centroid")
        } else if q.sample {
            Some("sample")
        } else {
            None
        });
        if let Some(word) = interpolated {
            let between = match storage {
                Some(S::In) => stage != Stage::Vertex,
                Some(S::Out) => stage != Stage::Fragment,
                Some(S::Varying) => true,
                _ => false,
            };
            if !between {
                fail!(at, "'{word}' : only an input or output between stages is interpolated");
            }
        }
        let layout = self.layout_of(q)?;
        let base = self.element(&decl.ty)?;
        let mut checked = Vec::new();
        for one in &decl.declarators {
            let tree::Name { text: name, at: here } = one.name;
            let dims: Vec<&Option<tree::Expr>> =
                one.arrays.iter().chain(&decl.ty.arrays).collect();
            if dims.len() > 1 && !self.language.has(Feature::ArraysOfArrays) {
                fail!(here, "'{name}' : arrays of arrays are not allowed");
            }
            let ty = self.declared_array(one, base.clone(), &dims, storage, q.patch)?;
            if ty == Type::Void {
                fail!(here, "'{name}' : illegal use of type 'void'");
            }
            let what = match storage {
                Some(S::Uniform) => Some(What::Uniform),
                Some(S::In) => Some(What::In),
                Some(S::Out) => Some(What::Out),
                Some(S::Shared) => Some(What::Shared),
                _ => None,
            };
            if let Some(what) = what {
                self.check_layout(&layout, at, what, Some(&ty))?;
            } else if let Some((first, _)) = layout.0.first() {
                fail!(at, "'{first}' : layout qualifier not allowed here");
            }
            self.check_storage(one, &ty, storage, q, &layout)?;
            let initializer = self.initializer(one, &ty, storage, global)?;
            if self.scope().contains_key(name) {
                fail!(here, "'{name}' : redefinition");
            }
            if name.starts_with("gl_") {
                if !(global && self.redeclares(name, &ty, storage, q)) {
                    fail!(here, "'{name}' : identifiers starting with \"gl_\" are reserved");
                }
                if let Some(id) = self.builtin(name) {
                    let symbol = &mut self.shader.symbols[id];
                    symbol.ty = ty;
                    symbol.qualifiers = Some(variable_qualifiers(q, &layout));
                    symbol.invariant |= q.invariant;
                    checked.push((id, None));
                }
                continue;
            }
            let kept = match storage {
                None if global => Storage::Global,
                None => Storage::Local,
                Some(S::Const) => Storage::Const,
                Some(S::Attribute) => Storage::Attribute,
                Some(S::Uniform) => Storage::Uniform,
                Some(S::Varying) => Storage::Varying,
                Some(S::In) => Storage::In,
                Some(S::Out) => Storage::Out,
                Some(S::Buffer) => Storage::Buffer,
                Some(S::Shared) => Storage::Shared,
            };
            let id = self.add(name, ty, kept, here);
            let modern = self.modern;
            let symbol = &mut self.shader.symbols[id];
            symbol.global = global;
            symbol.invariant = q.invariant;
            if kept == Storage::Const {
                symbol.constant = initializer.as_ref().and_then(|made| made.constant.clone());
            }
            if modern {
                symbol.qualifiers = Some(variable_qualifiers(q, &layout));
            }
            if global {
                symbol.initializer = initializer;
                self.add_global(id);
            } else {
                self.scope().insert(name.into(), Entry::Variable(id));
                checked.push((id, initializer));
            }
        }
        Ok(checked)
    }

    /// A declaration's initializer as a value of its type; None without one.
    fn initializer(
        &mut self,
        one: &tree::Declarator,
        ty: &Type,
        storage: Option<tree::Storage>,
        global: bool,
    ) -> Result<Option<Expr>> {
        let tree::Name { text: name, at } = one.name;
        let constant = storage == Some(tree::Storage::Const);
        let Some(given) = &one.initializer else {
            if constant {
                fail!(at, "'{name}' : a const variable must be initialized");
            }
            return Ok(None);
        };
        let value = match &given.node {
            tree::Node::List(_) => self.from_list(given, ty)?,
            _ => self.expr(given)?,
        };
        let value = self.assigned(value, ty, at)?;
        if !value.is_constant() {
            if storage == Some(tree::Storage::Uniform) {
                fail!(at, "'{name}' : a uniform initializer must be a constant expression");
            }
            if constant && global && self.modern {
                fail!(at, "'{name}' : a const variable at global scope needs a constant initializer");
            }
            if constant && self.modern && !self.language.has(Feature::ShadingLanguage420Pack) {
                fail!(
                    at,
                    "'{name}' : a const variable needs a constant initializer before version 420"
                );
            }
        }
        Ok(Some(value))
    }

    /// A declared type with its dimensions, an unsized one sized by the initializer or by the
    /// stage: a geometry input by the primitive, a tessellation input by gl_MaxPatchVertices,
    /// a control output by its vertices.
    fn declared_array(
        &mut self,
        one: &tree::Declarator,
        base: Type,
        dims: &[&Option<tree::Expr>],
        storage: Option<tree::Storage>,
        patch: bool,
    ) -> Result<Type> {
        let tree::Name { text: name, at } = one.name;
        match dims.iter().position(|dim| dim.is_none()) {
            None => return self.wrap(base, dims, at),
            Some(0) => (),
            Some(_) => fail!(at, "'{name}' : only the outermost dimension may be unsized"),
        }
        if dims.len() == 1 && matches!(name, "gl_TexCoord" | "gl_ClipDistance" | "gl_CullDistance")
        {
            let known = builtins::builtin(self.stage, &self.language, name);
            return Ok(known.map_or(base, |known| known.ty));
        }
        let inner = self.wrap(base, &dims[1..], at)?;
        let tessellates = matches!(self.stage, Stage::TessControl | Stage::TessEvaluation);
        if storage == Some(tree::Storage::In) && !patch {
            if self.stage == Stage::Geometry {
                return Ok(array(inner, self.input_vertices().unwrap_or(0)));
            }
            if tessellates {
                return Ok(array(inner, limits::PATCH_VERTICES));
            }
        }
        if storage == Some(tree::Storage::Out) && self.stage == Stage::TessControl && !patch {
            return Ok(array(inner, self.shader.output.number("vertices").unwrap_or(0)));
        }
        let given = match &one.initializer {
            Some(list) if matches!(list.node, tree::Node::List(_)) => {
                self.from_list(list, &array(inner.clone(), 0))?.ty
            }
            Some(value) => self.expr(value)?.ty,
            None => Type::Void,
        };
        let Type::Array(given) = given else {
            fail!(at, "'{name}' : an unsized array needs an initializer of a sized array");
        };
        Ok(array(inner, given.1))
    }

    /// What each storage takes (sections 4.3.4 to 4.3.8).
    fn check_storage(
        &mut self,
        one: &tree::Declarator,
        ty: &Type,
        storage: Option<tree::Storage>,
        q: &tree::Qualifiers,
        layout: &Layout,
    ) -> Result<()> {
        use tree::Storage as S;
        let tree::Name { text: name, at } = one.name;
        let leaf = ty.innermost();
        let float = |ty: &Type| ty.base() == Some(Base::Float);
        let uniform = storage == Some(S::Uniform);
        let matrix = |ty: &Type| matches!(ty, Type::Matrix { .. });
        if storage == Some(S::Attribute) && !(float(ty) || matrix(ty)) {
            fail!(
                at,
                "'{name}' : an attribute must be a float, a floating-point vector or a matrix"
            );
        }
        let whole = self.language.extension("GL_EXT_gpu_shader4")
            && matches!(leaf.base(), Some(Base::Int | Base::Uint));
        if storage == Some(S::Varying) && !(float(leaf) || matrix(leaf) || whole) {
            fail!(
                at,
                "'{name}' : a varying must be a float, a floating-point vector, a matrix or an \
                 array of them"
            );
        }
        if ty.holds_sampler() && !uniform {
            fail!(at, "'{name}' : a sampler must be a uniform or a function parameter");
        }
        if ty.holds_opaque() && !uniform {
            fail!(at, "'{name}' : an {leaf} must be a uniform or a function parameter");
        }
        let initialized = one.initializer.is_some();
        if initialized
            && matches!(
                storage,
                Some(S::Attribute | S::Varying | S::In | S::Out | S::Shared)
            )
        {
            fail!(at, "'{name}' : cannot initialize this type of qualifier");
        }
        if uniform && initialized && self.language.version < 120 {
            fail!(at, "'{name}' : a uniform initializer needs version 120");
        }
        if uniform && initialized && ty.holds_opaque() {
            fail!(at, "'{name}' : an opaque uniform cannot be initialized");
        }
        if matches!(storage, Some(S::In | S::Out)) {
            self.check_between(one.name, ty, storage == Some(S::In), q)?;
        }
        if let (true, Type::Image(image)) = (uniform, leaf) {
            let format = layout.0.iter().find_map(|(word, _)| {
                super::qualifiers::image_format(word).map(|base| (word, base))
            });
            match format {
                None if !q.memory.has(tree::Memory::WRITEONLY) => {
                    fail!(at, "'{name}' : an image not writeonly needs a format layout qualifier")
                }
                Some((word, base)) if base != image.sampled => {
                    fail!(at, "'{word}' : the format does not match the image's type")
                }
                _ => (),
            }
        }
        if !matches!(leaf, Type::Image(_)) && q.memory.0 != 0 {
            let word = q.first_memory;
            fail!(at, "'{word}' : only an image or a buffer takes a memory qualifier");
        }
        if uniform && *leaf == Type::Atomic && layout.number("binding").is_none() {
            fail!(at, "'{name}' : an atomic counter needs a binding");
        }
        Ok(())
    }

    /// What a stage's input or output may be.
    fn check_between(
        &self,
        name: tree::Name,
        ty: &Type,
        input: bool,
        q: &tree::Qualifiers,
    ) -> Result<()> {
        let tree::Name { text: name, at } = name;
        let stage = self.stage;
        let leaf = ty.innermost();
        let base = leaf.base();
        if base == Some(Base::Bool) {
            fail!(at, "'{name}' : an input or output cannot be a boolean");
        }
        let structured = matches!(leaf, Type::Struct(_));
        if input && stage == Stage::Vertex && structured {
            fail!(at, "'{name}' : a vertex input cannot be a structure");
        }
        let matrix = matches!(leaf, Type::Matrix { .. });
        if !input
            && stage == Stage::Fragment
            && (matrix || structured || base == Some(Base::Double))
        {
            fail!(
                at,
                "'{name}' : a fragment output must be a scalar or a vector of float, int or uint"
            );
        }
        let whole = matches!(base, Some(Base::Int | Base::Uint | Base::Double));
        let flat = q.interpolation == Some(tree::Interpolation::Flat);
        let fragment_input = input && stage == Stage::Fragment;
        let vertex_output = !input && stage == Stage::Vertex && self.language.version < 150;
        if whole && !flat && (fragment_input || vertex_output) {
            let side = if input { "fragment input" } else { "vertex output" };
            fail!(at, "'{name}' : an integer or double {side} must be qualified flat");
        }
        let per_vertex = match stage {
            Stage::Geometry | Stage::TessEvaluation => input,
            Stage::TessControl => true,
            _ => false,
        };
        if !q.patch && !ty.is_array() && per_vertex {
            let side = if input { "input" } else { "output" };
            fail!(at, "'{name}' : a per-vertex {side} of this stage must be an array");
        }
        if stage == Stage::Compute {
            fail!(at, "'{name}' : a compute shader has no inputs or outputs");
        }
        Ok(())
    }

    /// Whether a `gl_` name is declared as the language allows: given a size, invariance, an
    /// interpolation or a layout again (sections 7.1.1 and 4.4).
    fn redeclares(
        &self,
        name: &str,
        ty: &Type,
        storage: Option<tree::Storage>,
        q: &tree::Qualifiers,
    ) -> bool {
        use tree::Storage as S;
        let Some(builtin) = builtins::builtin(self.stage, &self.language, name) else {
            return false;
        };
        let fits = match storage {
            Some(S::Varying) => true,
            Some(S::In) => matches!(builtin.role, Role::In | Role::Attribute),
            Some(S::Out) => builtin.role == Role::Out,
            _ => false,
        };
        if matches!(name, "gl_TexCoord" | "gl_ClipDistance" | "gl_CullDistance") {
            let (Type::Array(given), Type::Array(known)) = (ty, &builtin.ty) else {
                return false;
            };
            return fits && given.0 == known.0 && given.1 <= known.1;
        }
        let placed = !q.layout.is_empty() && !matches!(name, "gl_FragCoord" | "gl_FragDepth");
        fits && !placed && *ty == builtin.ty
    }

    /// `subroutine uniform T name;` (section 4.3.9).
    fn subroutine_uniform(
        &mut self,
        decl: &tree::Variables,
    ) -> Result<Vec<(SymbolId, Option<Expr>)>> {
        if !self.language.has(Feature::Subroutine) {
            fail!(decl.at, "'subroutine' : needs version 400");
        }
        let type_name = decl.ty.at.text;
        if !self.shader.subroutine_types.iter().any(|one| &*one.name == type_name) {
            fail!(decl.ty.at.at, "'{type_name}' : not a subroutine type");
        }
        let layout = self.layout_of(&decl.qualifiers)?;
        self.check_layout(&layout, decl.at, What::Subroutine, None)?;
        for one in &decl.declarators {
            let tree::Name { text: name, at } = one.name;
            let id = self.add(name, Type::Void, Storage::Uniform, at);
            if self.scopes[0].contains_key(name) {
                fail!(at, "'{name}' : redefinition");
            }
            let symbol = &mut self.shader.symbols[id];
            symbol.subroutine = Some(type_name.into());
            symbol.qualifiers = Some(variable_qualifiers(&decl.qualifiers, &layout));
            self.add_global(id);
        }
        Ok(Vec::new())
    }

    /// An interface block (section 4.3.9).
    fn block(&mut self, decl: &tree::Block) -> Result<()> {
        use tree::Storage as S;
        let q = &decl.qualifiers;
        let at = decl.at;
        let asked = q.storage.unwrap_or(S::Uniform);
        let word = asked.text();
        let stage = self.stage;
        let between = matches!(asked, S::In | S::Out);
        if asked == S::Uniform && !self.language.has(Feature::UniformBlocks) {
            fail!(at, "'uniform' : a uniform block needs version 140");
        }
        if between && !self.language.has(Feature::IoBlocks) {
            fail!(at, "'{word}' : an input or output block needs version 150");
        }
        let (storage, what) = match asked {
            S::Uniform => (Storage::Uniform, What::BlockUniform),
            S::Buffer => (Storage::Buffer, What::BlockBuffer),
            S::In => (Storage::In, What::BlockIn),
            S::Out => (Storage::Out, What::BlockOut),
            _ => fail!(at, "'{word}' : not a storage a block may have"),
        };
        if (asked == S::In && stage == Stage::Vertex)
            || (asked == S::Out && stage == Stage::Fragment)
            || (between && stage == Stage::Compute)
        {
            let side = if asked == S::In { "input" } else { "output" };
            fail!(at, "'{word}' : this stage has no {side} blocks");
        }
        let layout = self.layout_of(q)?;
        self.check_layout(&layout, at, what, None)?;
        let mut effective = match asked {
            S::Uniform => self.shader.uniform.clone(),
            S::Buffer => self.shader.buffer.clone(),
            _ => Layout::default(),
        };
        replace_defaults(&mut effective, &layout);
        if !between && !effective.has_any(&PACKINGS) {
            effective.set("shared", None);
        }
        if !between && !effective.has_any(&MATRIX_ORDERS) {
            effective.set("column_major", None);
        }
        let name = decl.name.text;
        let per_vertex = name == "gl_PerVertex";
        if name.starts_with("gl_") && !per_vertex {
            fail!(
                decl.name.at,
                "'{name}' : identifiers starting with \"gl_\" are reserved"
            );
        }
        let members = self.block_members(decl, storage, &effective, per_vertex)?;
        let id = self.take_id() as i32;
        let fields =
            members.iter().map(|m| Field { name: m.name.clone(), ty: m.ty.clone() }).collect();
        let ty = Type::Struct(Rc::new(Struct { name: name.into(), fields, id }));
        let packing = if effective.has("std430") {
            Some(Packing::Std430)
        } else if effective.has("std140") {
            Some(Packing::Std140)
        } else {
            None
        };
        let number = |m: &BlockMember, key| m.qualifiers.layout.number(key);
        let placed = members
            .iter()
            .any(|m| number(m, "offset").is_some() || number(m, "align").is_some());
        if placed && packing.is_none() && !between {
            fail!(at, "'offset' : a member is placed only in a std140 or std430 block");
        }
        let laid = match packing {
            None => None,
            Some(packing) => {
                let asked = members.iter().map(|m| layout::Asked {
                    name: &m.name,
                    ty: &m.ty,
                    row_major: m.qualifiers.layout.has("row_major"),
                    offset: number(m, "offset"),
                    align: number(m, "align"),
                });
                match layout::block(asked, packing) {
                    Ok(laid) => Some(laid),
                    Err(message) => fail!(at, "{message}"),
                }
            }
        };
        if self.shader.blocks.iter().any(|b| &*b.name == name && b.storage == storage) {
            fail!(decl.name.at, "'{name}' : redefinition of a block");
        }
        let block = self.shader.blocks.len();
        self.shader.blocks.push(Block {
            name: name.into(),
            instance: decl.instance.as_ref().map(|one| one.name.text.into()),
            storage,
            ty: ty.clone(),
            arrays: Vec::new(),
            layout: effective,
            members,
            per_vertex,
            laid,
            at,
        });
        if let Some(instance) = &decl.instance {
            return self.block_instance(block, instance, ty, q);
        }
        if per_vertex {
            return Ok(());
        }
        for k in 0..self.shader.blocks[block].members.len() {
            let member = &self.shader.blocks[block].members[k];
            let (name, ty) = (member.name.clone(), member.ty.clone());
            let qualifiers = member.qualifiers.clone();
            if self.scopes[0].contains_key(&name) {
                fail!(at, "'{name}' : redefinition");
            }
            let id = self.add(&name, ty, storage, at);
            self.shader.symbols[id].block = Some(block);
            self.shader.symbols[id].qualifiers = Some(qualifiers);
            self.add_global(id);
        }
        Ok(())
    }

    fn block_members(
        &mut self,
        decl: &tree::Block,
        storage: Storage,
        effective: &Layout,
        per_vertex: bool,
    ) -> Result<Vec<BlockMember>> {
        let buffer = storage == Storage::Buffer;
        let known = match builtins::per_vertex(&self.language) {
            Type::Struct(known) if per_vertex => Some(known),
            _ => None,
        };
        let known = |name: &str| known.as_ref()?.field(name).map(|field| field.ty.clone());
        let mut members: Vec<BlockMember> = Vec::new();
        for (m, member) in decl.members.iter().enumerate() {
            let q = &member.qualifiers;
            let here = q.at.at;
            if let Some(own) = q.storage.filter(|&own| q_storage(own) != Some(storage)) {
                fail!(here, "'{}' : a member takes its block's storage", own.text());
            }
            let layout = self.layout_of(q)?;
            self.check_layout(&layout, here, What::Member, None)?;
            if q.memory.0 != 0 && !buffer {
                fail!(
                    here,
                    "'{}' : only a buffer block's member takes a memory qualifier",
                    q.first_memory
                );
            }
            let base = self.element(&member.ty)?;
            for (d, one) in member.declarators.iter().enumerate() {
                let tree::Name { text: name, at } = one.name;
                let dims: Vec<&Option<tree::Expr>> =
                    one.arrays.iter().chain(&member.ty.arrays).collect();
                let last = m == decl.members.len() - 1 && d == member.declarators.len() - 1;
                let unsized_any = dims.iter().any(|dim| dim.is_none());
                let runtime = buffer && last && matches!(dims.first(), Some(None));
                let distances =
                    per_vertex && matches!(name, "gl_ClipDistance" | "gl_CullDistance");
                if unsized_any && !runtime && !distances {
                    fail!(
                        at,
                        "'{name}' : only a buffer block's last member may be an unsized array"
                    );
                }
                let ty = if runtime {
                    array(self.wrap(base.clone(), &dims[1..], at)?, 0)
                } else if unsized_any {
                    known(name).unwrap_or(base.clone())
                } else {
                    self.wrap(base.clone(), &dims, at)?
                };
                if ty.holds_opaque() {
                    fail!(at, "'{name}' : a block member cannot be an {}", ty.innermost());
                }
                if ty == Type::Void {
                    fail!(at, "'{name}' : illegal use of type 'void'");
                }
                if members.iter().any(|one| &*one.name == name) {
                    fail!(at, "'{name}' : redefinition of a block member");
                }
                if per_vertex {
                    let same = match (known(name), &ty) {
                        (Some(Type::Array(a)), Type::Array(b)) => a.0 == b.0,
                        (Some(known), ty) => known == *ty,
                        (None, _) => false,
                    };
                    if !same {
                        fail!(at, "'{name}' : not a member of gl_PerVertex");
                    }
                }
                let mut own = layout.clone();
                if !own.has_any(&MATRIX_ORDERS) {
                    if let Some(order) = MATRIX_ORDERS.iter().find(|one| effective.has(one)) {
                        own.set(order, None);
                    }
                }
                let qualifiers = variable_qualifiers(q, &own);
                members.push(BlockMember { name: name.into(), ty, qualifiers });
            }
        }
        Ok(members)
    }

    fn block_instance(
        &mut self,
        block: BlockId,
        instance: &tree::Declarator,
        ty: Type,
        q: &tree::Qualifiers,
    ) -> Result<()> {
        let tree::Name { text: name, at } = instance.name;
        let storage = self.shader.blocks[block].storage;
        let dims = refs(&instance.arrays);
        let per = match self.stage {
            Stage::Geometry | Stage::TessEvaluation => storage == Storage::In,
            Stage::TessControl => matches!(storage, Storage::In | Storage::Out),
            _ => false,
        };
        let ty = if per && matches!(dims.first(), Some(None)) {
            self.declared_array(instance, ty, &dims, q.storage, q.patch)?
        } else {
            self.wrap(ty, &dims, at)?
        };
        let mut inner = &ty;
        while let Type::Array(made) = inner {
            self.shader.blocks[block].arrays.push(made.1);
            inner = &made.0;
        }
        if self.shader.blocks[block].per_vertex {
            if name != "gl_in" && name != "gl_out" {
                fail!(at, "'{name}' : gl_PerVertex is redeclared as gl_in or gl_out only");
            }
            let Some(id) = self.builtin(name) else {
                fail!(at, "'{name}' : not available in the {} shader", self.stage.name());
            };
            self.shader.symbols[id].block = Some(block);
            return Ok(());
        }
        if self.scopes[0].contains_key(name) {
            fail!(at, "'{name}' : redefinition");
        }
        let id = self.add(name, ty, storage, at);
        let layout = &self.shader.blocks[block].layout;
        self.shader.symbols[id].qualifiers = Some(variable_qualifiers(q, layout));
        self.shader.symbols[id].block = Some(block);
        self.add_global(id);
        Ok(())
    }

    fn function(&mut self, decl: &tree::Function) -> Result<()> {
        let tree::Name { text: name, at } = decl.name;
        let returns = self.resolve(&decl.returns)?;
        if (returns.is_array() && !self.modern) || returns.holds_opaque() {
            fail!(at, "'{name}' : a function cannot return a sampler or an array");
        }
        if name.starts_with("gl_") {
            fail!(at, "'{name}' : identifiers starting with \"gl_\" are reserved");
        }
        let version = self.language.version;
        if (120..400).contains(&version) && !builtins::overloads(name, &self.language).is_empty() {
            fail!(at, "'{name}' : a built-in function cannot be redefined or overloaded");
        }
        let mut params = Vec::new();
        for one in &decl.params {
            let mut ty = self.resolve(&one.ty)?;
            if one.arrays.iter().any(Option::is_none) {
                fail!(one.at, "a parameter array needs a size");
            }
            ty = self.wrap(ty, &refs(&one.arrays), one.at)?;
            if ty == Type::Void {
                fail!(one.at, "'void' : illegal use of type 'void'");
            }
            if ty.holds_sampler() && one.direction != Direction::In {
                fail!(one.at, "a sampler parameter cannot be out or inout");
            }
            if one.memory.0 != 0 && !matches!(ty.innermost(), Type::Image(_)) {
                let word = one.first_memory;
                fail!(one.at, "'{word}' : only an image parameter takes a memory qualifier");
            }
            params.push(Param { ty, direction: one.direction, symbol: None });
        }
        let types: Vec<String> = params.iter().map(|one| format!("{}", one.ty)).collect();
        let key: Rc<str> = format!("{name}({})", types.join(",")).into();
        let count = params.len();
        let made = Function {
            name: name.into(),
            key: key.clone(),
            params,
            returns,
            body: None,
            calls: Vec::new(),
            uses: Vec::new(),
            at,
            subroutines: Vec::new(),
            subroutine_index: None,
            streams: Vec::new(),
        };
        let q = &decl.qualifiers;
        if q.subroutine.is_some() && !self.language.has(Feature::Subroutine) {
            fail!(at, "'subroutine' : needs version 400");
        }
        if q.subroutine.as_ref().is_some_and(Vec::is_empty) && decl.body.is_none() {
            // A subroutine type: a name for a signature (section 6.1.2).
            let known = self.shader.subroutine_types.iter().any(|one| &*one.name == name);
            if known || self.scopes[0].contains_key(name) {
                fail!(at, "'{name}' : redefinition");
            }
            self.shader.subroutine_types.push(made);
            return Ok(());
        }
        let list = match self.scopes[0].get(name) {
            None => Vec::new(),
            Some(Entry::Functions(list)) => list.clone(),
            Some(_) => fail!(at, "'{name}' : redefinition"),
        };
        if name == "main" && (count > 0 || made.returns != Type::Void) {
            fail!(at, "'main' : must be declared as void main()");
        }
        let id = self.declare(made, list, decl.body.is_some())?;
        if let Some(types) = q.subroutine.as_ref().filter(|types| !types.is_empty()) {
            self.subroutine_of(id, types, q)?;
        }
        match &decl.body {
            Some(body) => self.define(id, decl, body),
            None => Ok(()),
        }
    }

    /// The function a prototype or a definition declares: one declared before, or a new one.
    fn declare(
        &mut self,
        made: Function,
        mut list: Vec<FunctionId>,
        defines: bool,
    ) -> Result<FunctionId> {
        let (name, at) = (made.name.clone(), made.at);
        let known = list.iter().copied().find(|&id| self.shader.functions[id].key == made.key);
        let Some(id) = known else {
            list.push(self.shader.functions.len());
            self.shader.functions.push(made);
            self.scopes[0].insert(name, Entry::Functions(list));
            return Ok(self.shader.functions.len() - 1);
        };
        let modern = self.modern;
        let old = &mut self.shader.functions[id];
        if old.returns != made.returns {
            fail!(at, "'{name}' : overloaded functions must have the same return type");
        }
        let directions = |one: &Function| -> Vec<Direction> {
            one.params.iter().map(|param| param.direction).collect()
        };
        if modern && directions(old) != directions(&made) {
            fail!(at, "'{name}' : redeclared with different parameter qualifiers");
        }
        if defines {
            if old.body.is_some() {
                fail!(at, "'{name}' : function already has a body");
            }
            // A definition's parameters are its own.
            old.params = made.params;
        }
        Ok(id)
    }

    /// `subroutine(T)` before a function: what it may be called as.
    fn subroutine_of(
        &mut self,
        id: FunctionId,
        types: &[tree::Name],
        q: &tree::Qualifiers,
    ) -> Result<()> {
        let function = &self.shader.functions[id];
        let (name, at) = (function.name.clone(), function.at);
        for one in types {
            let known = self.shader.subroutine_types.iter().find(|ty| &*ty.name == one.text);
            let Some(ty) = known else {
                fail!(one.at, "'{}' : not a subroutine type", one.text);
            };
            let same = ty.returns == function.returns
                && ty.params.len() == function.params.len()
                && ty.params.iter().zip(&function.params)
                    .all(|(a, b)| a.ty == b.ty && a.direction == b.direction);
            if !same {
                fail!(at, "'{name}' : does not match subroutine type '{}'", one.text);
            }
        }
        if matches!(self.scopes[0].get(&*name), Some(Entry::Functions(list)) if list.len() > 1) {
            fail!(at, "'{name}' : a subroutine function cannot be overloaded");
        }
        let index = self.layout_of(q)?.number("index");
        let function = &mut self.shader.functions[id];
        function.subroutines = types.iter().map(|one| one.text.into()).collect();
        function.subroutine_index = index.or(function.subroutine_index);
        Ok(())
    }

    fn define(
        &mut self,
        id: FunctionId,
        decl: &tree::Function,
        body: &[tree::Stmt],
    ) -> Result<()> {
        self.current = Some(id);
        self.returned = false;
        self.scopes.push(BTreeMap::new());
        for (k, one) in decl.params.iter().enumerate() {
            let Some(name) = one.name else { continue };
            if self.scope().contains_key(name) {
                fail!(one.at, "'{name}' : redefinition");
            }
            let ty = self.shader.functions[id].params[k].ty.clone();
            let made = self.add(name, ty, Storage::Param, one.at);
            let symbol = &mut self.shader.symbols[made];
            symbol.direction = one.direction;
            symbol.readonly = one.constant;
            if one.memory.0 != 0 {
                symbol.qualifiers =
                    Some(Qualifiers { memory: one.memory, ..Qualifiers::default() });
            }
            self.shader.functions[id].params[k].symbol = Some(made);
            self.scope().insert(name.into(), Entry::Variable(made));
        }
        let body = self.statements(body)?;
        self.shader.functions[id].body = Some(body);
        self.scopes.pop();
        self.current = None;
        Ok(())
    }

    fn external(&mut self, decl: &Decl) -> Result<()> {
        match decl {
            // A struct declared on its own.
            Decl::Variables(decl) if decl.declarators.is_empty() => {
                self.element(&decl.ty)?;
            }
            Decl::Variables(decl) => {
                self.variables(decl, true)?;
            }
            Decl::Function(decl) => self.function(decl)?,
            Decl::Block(decl) => self.block(decl)?,
            Decl::Defaults(at, q) => self.defaults(*at, q)?,
            Decl::Invariant(_, names) => {
                for one in names {
                    let id = self.named(one.text).filter(|&id| self.varies(id));
                    let Some(id) = id else {
                        fail!(one.at, "'{}' : only a varying can be made invariant", one.text);
                    };
                    self.shader.symbols[id].invariant = true;
                }
            }
            Decl::Precise(names) => {
                for one in names {
                    let Some(id) = self.named(one.text) else {
                        fail!(one.at, "'{}' : undeclared identifier", one.text);
                    };
                    self.shader.symbols[id].precise = true;
                }
            }
            Decl::Empty => (),
        }
        Ok(())
    }

    /// The variable a name names, a built-in one too.
    fn named(&mut self, name: &str) -> Option<SymbolId> {
        match self.lookup(name) {
            Some(Entry::Variable(id)) => Some(id),
            _ => self.builtin(name),
        }
    }

    /// Whether a variable may be made invariant.
    fn varies(&self, id: SymbolId) -> bool {
        let symbol = self.symbol(id);
        matches!(symbol.storage, Storage::Varying | Storage::Out)
            || matches!(symbol.builtin, Some(Role::Out | Role::In))
            || (symbol.storage == Storage::In
                && self.stage != Stage::Vertex
                && self.language.version < 420)
    }

    /// A fragment shader writes gl_FragColor, gl_FragData or its own outputs, not two of them.
    fn fragment_outputs(&self) -> Result<()> {
        let shader = &self.shader;
        let used = |name: &str| {
            let id = shader.builtins.iter().find(|&&id| &*shader.symbols[id].name == name);
            id.is_some_and(|id| shader.functions.iter().any(|f| f.uses.contains(id)))
        };
        let (color, data) = (used("gl_FragColor"), used("gl_FragData"));
        if color && data {
            fail!(
                NOWHERE,
                "'gl_FragColor' : a shader cannot write both gl_FragColor and gl_FragData"
            );
        }
        let own = shader.globals.iter().find(|&&id| shader.symbols[id].storage == Storage::Out);
        if let (Some(&own), true) = (own, color || data) {
            let own = self.symbol(own);
            fail!(
                own.at,
                "'{}' : a shader cannot write both gl_FragColor or gl_FragData and its own outputs",
                own.name
            );
        }
        Ok(())
    }

    // Statements.

    fn statements(&mut self, list: &[tree::Stmt]) -> Result<Vec<Stmt>> {
        list.iter().map(|one| self.statement(one)).collect()
    }

    /// A statement in a scope of its own.
    fn scoped(&mut self, one: &tree::Stmt) -> Result<Box<Stmt>> {
        self.scopes.push(BTreeMap::new());
        let made = self.statement(one)?;
        self.scopes.pop();
        Ok(Box::new(made))
    }

    /// A loop's body.
    fn looped(&mut self, body: &tree::Stmt) -> Result<Box<Stmt>> {
        self.loops += 1;
        self.control += 1;
        let body = self.scoped(body)?;
        self.control -= 1;
        self.loops -= 1;
        Ok(body)
    }

    fn local(&mut self, at: Pos, decl: &Decl) -> Result<Stmt> {
        match decl {
            Decl::Empty => Ok(Stmt::Empty),
            Decl::Variables(decl) => Ok(Stmt::Declaration(self.variables(decl, false)?)),
            Decl::Invariant(at, _) => fail!(*at, "'invariant' : only allowed at global scope"),
            Decl::Precise(names) => {
                for one in names {
                    let Some(Entry::Variable(id)) = self.lookup(one.text) else {
                        fail!(one.at, "'{}' : undeclared identifier", one.text);
                    };
                    self.shader.symbols[id].precise = true;
                }
                Ok(Stmt::Empty)
            }
            Decl::Block(tree::Block { at, qualifiers, .. }) | Decl::Defaults(at, qualifiers) => {
                let word = qualifiers.storage.map_or("null", |storage| storage.text());
                fail!(*at, "'{word}' : only allowed at global scope")
            }
            Decl::Function(_) => fail!(at, "syntax error"),
        }
    }

    fn statement(&mut self, one: &tree::Stmt) -> Result<Stmt> {
        let at = one.at;
        Ok(match &one.kind {
            StmtKind::Empty => Stmt::Empty,
            StmtKind::Block(body) => {
                self.scopes.push(BTreeMap::new());
                let body = self.statements(body)?;
                self.scopes.pop();
                Stmt::Block(body)
            }
            StmtKind::Declaration(decl) => self.local(at, decl)?,
            StmtKind::Expr(value) => Stmt::Expr(self.expr(value)?),
            StmtKind::If(test, then, otherwise) => {
                let test = self.boolean(test, "if")?;
                self.control += 1;
                let then = self.scoped(then)?;
                let otherwise = match otherwise {
                    Some(otherwise) => Some(self.scoped(otherwise)?),
                    None => None,
                };
                self.control -= 1;
                Stmt::If(test, then, otherwise)
            }
            StmtKind::For(init, test, update, body) => {
                self.scopes.push(BTreeMap::new());
                let init = Box::new(self.statement(init)?);
                let test = match test {
                    Some(test) => Some(self.test(test, "for")?),
                    None => None,
                };
                let update = match update {
                    Some(update) => Some(self.expr(update)?),
                    None => None,
                };
                // Its body is in the scope its variable is in.
                self.loops += 1;
                self.control += 1;
                let body = Box::new(self.statement(body)?);
                self.control -= 1;
                self.loops -= 1;
                self.scopes.pop();
                Stmt::For(init, test, update, body)
            }
            StmtKind::While(test, body) => {
                self.scopes.push(BTreeMap::new());
                let test = self.test(test, "while")?;
                let body = self.looped(body)?;
                self.scopes.pop();
                Stmt::While(test, body)
            }
            StmtKind::Do(body, test) => {
                let body = self.looped(body)?;
                Stmt::Do(body, self.boolean(test, "do")?)
            }
            StmtKind::Switch(test, body) => self.switch(at, test, body)?,
            StmtKind::Case(_) => fail!(at, "'case' : only allowed in a switch"),
            StmtKind::Default => fail!(at, "'default' : only allowed in a switch"),
            StmtKind::Return(value) => self.returns(at, value.as_ref())?,
            StmtKind::Break => {
                if self.loops == 0 && self.switches == 0 {
                    fail!(at, "'break' : statement only allowed in loops");
                }
                Stmt::Break
            }
            StmtKind::Continue => {
                if self.loops == 0 {
                    fail!(at, "'continue' : statement only allowed in loops");
                }
                Stmt::Continue
            }
            StmtKind::Discard => match self.stage {
                Stage::Fragment => Stmt::Discard,
                Stage::Vertex => fail!(at, "'discard' : not supported in vertex shaders"),
                _ => fail!(at, "'discard' : supported in fragment shaders only"),
            },
        })
    }

    fn returns(&mut self, at: Pos, value: Option<&tree::Expr>) -> Result<Stmt> {
        let Some(id) = self.current else { fail!(at, "syntax error") };
        let function = &self.shader.functions[id];
        let returns = function.returns.clone();
        if &*function.name == "main" && self.control == 0 {
            self.returned = true;
        }
        let Some(value) = value else {
            if returns != Type::Void {
                fail!(at, "'return' : non-void function must return a value");
            }
            return Ok(Stmt::Return(None));
        };
        let value = self.expr(value)?;
        if returns == Type::Void {
            fail!(at, "'return' : void function cannot return a value");
        }
        if !self.convertible(&value.ty, &returns) {
            fail!(at, "'return' : function return is not matching type");
        }
        Ok(Stmt::Return(Some(value.converted(&returns))))
    }

    /// A switch (section 6.2): an integer, constant labels of its type and none twice, a label
    /// before the first statement and a statement after the last label.
    fn switch(&mut self, at: Pos, test: &tree::Expr, body: &[tree::Stmt]) -> Result<Stmt> {
        let test = self.expr(test)?;
        if test.ty != INT && test.ty != UINT {
            fail!(at, "'switch' : the selector must be a scalar integer");
        }
        let label = |one: &tree::Stmt| match one.kind {
            StmtKind::Case(_) => Some("case"),
            StmtKind::Default => Some("default"),
            _ => None,
        };
        if let Some(first) = body.first().filter(|one| label(one).is_none()) {
            fail!(first.at, "'switch' : a statement before the first case label");
        }
        if let Some((last, word)) = body.last().and_then(|one| Some((one, label(one)?))) {
            fail!(last.at, "'{word}' : a label must be followed by a statement");
        }
        let mut seen: Vec<f64> = Vec::new();
        let mut defaulted = false;
        self.switches += 1;
        self.control += 1;
        self.scopes.push(BTreeMap::new());
        let mut made = Vec::with_capacity(body.len());
        for one in body {
            let at = one.at;
            made.push(match &one.kind {
                StmtKind::Case(value) => {
                    let value = self.expr(value)?;
                    if value.constant.is_none() || (value.ty != INT && value.ty != UINT) {
                        fail!(at, "'case' : the label must be a constant integer expression");
                    }
                    if !self.convertible(&value.ty, &test.ty) {
                        fail!(at, "'case' : the label's type is not the selector's");
                    }
                    let value = value.converted(&test.ty);
                    let key = value.constant.as_ref().map_or(0., |constant| constant[0]);
                    if seen.contains(&key) {
                        fail!(at, "'case' : the label {key} is used twice");
                    }
                    seen.push(key);
                    Stmt::Case(value)
                }
                StmtKind::Default => {
                    if defaulted {
                        fail!(at, "'default' : used twice in one switch");
                    }
                    defaulted = true;
                    Stmt::Default
                }
                _ => self.statement(one)?,
            });
        }
        self.scopes.pop();
        self.control -= 1;
        self.switches -= 1;
        Ok(Stmt::Switch(test, made))
    }

    fn boolean(&mut self, test: &tree::Expr, what: &str) -> Result<Expr> {
        let value = self.expr(test)?;
        if value.ty != BOOL {
            fail!(test.at, "'{what}' : the condition must be a scalar boolean expression");
        }
        Ok(value)
    }

    fn test(&mut self, test: &tree::Test, what: &str) -> Result<Test> {
        let (at, ty, name, value) = match test {
            tree::Test::Expr(test) => return Ok(Test::Expr(self.boolean(test, what)?)),
            tree::Test::Declares { at, ty, name, value } => (*at, ty, name, value),
        };
        let ty = self.resolve(ty)?;
        let value = self.expr(value)?;
        if ty != BOOL || value.ty != BOOL {
            fail!(at, "'{what}' : the condition must be a scalar boolean expression");
        }
        let id = self.add(name.text, ty, Storage::Local, name.at);
        self.scope().insert(name.text.into(), Entry::Variable(id));
        Ok(Test::Declares(id, value))
    }
}

pub fn refs<'a, 'b>(dims: &'b [Option<tree::Expr<'a>>]) -> Vec<&'b Option<tree::Expr<'a>>> {
    dims.iter().collect()
}

/// The storage a block of a written one has.
fn q_storage(storage: tree::Storage) -> Option<Storage> {
    Some(match storage {
        tree::Storage::Uniform => Storage::Uniform,
        tree::Storage::Buffer => Storage::Buffer,
        tree::Storage::In => Storage::In,
        tree::Storage::Out => Storage::Out,
        _ => return None,
    })
}

fn variable_qualifiers(q: &tree::Qualifiers, layout: &Layout) -> Qualifiers {
    Qualifiers {
        interpolation: q.interpolation,
        centroid: q.centroid,
        sample: q.sample,
        patch: q.patch,
        memory: q.memory,
        layout: layout.clone(),
    }
}

/// A later layout over an earlier one: its own packing or matrix order takes the place of the
/// other's (section 4.4.5).
pub fn replace_defaults(into: &mut Layout, layout: &Layout) {
    for group in [&PACKINGS[..], &MATRIX_ORDERS[..]] {
        if layout.has_any(group) {
            into.remove(group);
        }
    }
    for (name, value) in &layout.0 {
        into.set(name, *value);
    }
}
