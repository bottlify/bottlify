/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The grammar of GLSL (section 9), from the preprocessor's tokens to `tree`. It knows no types
//! beyond their names: `S x;` is a declaration only if `S` names one. The first error ends it.

use super::prelude::*;
use super::preprocess::{float, integer, precedence, Kind, Pos, Preprocessed, Token};
use super::tree::*;
use super::types::basic_type;
use super::versions::{Feature, Language};
use super::{Result, DEPTH};

const PRECISIONS: [&str; 3] = ["lowp", "mediump", "highp"];

struct Parser<'a> {
    source: &'a Preprocessed,
    language: &'a Language,
    at: usize,
    depth: u32,
    /// The structs declared so far, and the subroutine types.
    structs: Vec<&'a str>,
}

pub fn parse<'a>(source: &'a Preprocessed, language: &'a Language) -> Result<Vec<Decl<'a>>> {
    let mut p = Parser { source, language, at: 0, depth: 0, structs: Vec::new() };
    let mut decls = Vec::new();
    while p.peek().kind != Kind::End {
        if !p.accept(";") {
            decls.push(p.external()?);
        }
    }
    Ok(decls)
}

/// A token's text in a message, the end of the shader named as such.
fn shown(text: &str) -> &str {
    if text.is_empty() { "end of shader" } else { text }
}

impl<'a> Parser<'a> {
    fn ahead(&self, offset: usize) -> Token {
        let tokens = &self.source.tokens;
        tokens[(self.at + offset).min(tokens.len() - 1)]
    }

    fn peek(&self) -> Token {
        self.ahead(0)
    }

    fn text(&self, offset: usize) -> &'a str {
        self.source.text(self.ahead(offset))
    }

    fn is(&self, text: &str) -> bool {
        self.text(0) == text
    }

    fn name(&self) -> Name<'a> {
        Name { text: self.text(0), at: self.peek().at }
    }

    fn next(&mut self) -> (Token, &'a str) {
        let token = (self.peek(), self.text(0));
        self.at += 1;
        token
    }

    fn accept(&mut self, text: &str) -> bool {
        let found = self.is(text);
        self.at += found as usize;
        found
    }

    fn expect(&mut self, text: &str) -> Result<Pos> {
        let at = self.peek().at;
        if !self.accept(text) {
            fail!(at, "'{}' : syntax error, expected '{text}'", shown(self.text(0)));
        }
        Ok(at)
    }

    /// A word that is a keyword of this version, and the one asked for.
    fn is_word(&self, word: &str) -> bool {
        self.is(word) && self.language.keyword(word)
    }

    fn ident(&self, offset: usize) -> bool {
        self.ahead(offset).kind == Kind::Ident
    }

    fn identifier(&mut self) -> Result<Name<'a>> {
        let name = self.name();
        if self.ident(0) && self.language.reserved(name.text) {
            fail!(name.at, "'{}' : reserved word", name.text);
        }
        if !self.ident(0) || self.language.keyword(name.text) {
            fail!(name.at, "'{}' : syntax error, expected a name", shown(name.text));
        }
        self.at += 1;
        Ok(name)
    }

    fn names(&mut self) -> Result<Vec<Name<'a>>> {
        let mut names = vec![self.identifier()?];
        while self.accept(",") {
            names.push(self.identifier()?);
        }
        Ok(names)
    }

    /// One level deeper, refused past what the stack holds.
    fn deeper<T>(&mut self, read: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        if self.depth == DEPTH {
            fail!(self.peek().at, "'{}' : nested too deeply", shown(self.text(0)));
        }
        self.depth += 1;
        let out = read(self);
        self.depth -= 1;
        out
    }

    fn made(&self, at: Pos, node: Node<'a>) -> Result<Expr<'a>> {
        let made = Expr::new(at, node);
        if made.height > DEPTH {
            fail!(at, "'{}' : nested too deeply", shown(self.text(0)));
        }
        Ok(made)
    }

    /// GL_EXT_gpu_shader4 names the type by two words.
    fn unsigned_int(&self, offset: usize) -> bool {
        self.text(offset) == "unsigned" && self.text(offset + 1) == "int"
            && self.language.extension("GL_EXT_gpu_shader4")
    }

    fn starts_type(&self, offset: usize) -> bool {
        let text = self.text(offset);
        self.ident(offset)
            && (text == "struct"
                || self.unsigned_int(offset)
                || self.language.names_type(text)
                || self.structs.contains(&text))
    }

    fn qualifier_word(&self, offset: usize) -> bool {
        let text = self.text(offset);
        #[rustfmt::skip]
        let listed = matches!(text, "const" | "attribute" | "uniform" | "varying" | "in" | "out"
            | "inout" | "buffer" | "shared" | "invariant" | "precise" | "centroid" | "sample"
            | "patch" | "layout" | "subroutine" | "flat" | "smooth" | "noperspective")
            || MEMORY.contains(&text) || PRECISIONS.contains(&text);
        listed && self.ident(offset) && self.language.keyword(text)
    }

    fn layout(&mut self, into: &mut Vec<LayoutEntry<'a>>) -> Result<()> {
        self.expect("(")?;
        loop {
            let name = self.name();
            let (token, text) = self.next();
            // `shared` is a keyword and a layout qualifier both.
            if token.kind != Kind::Ident {
                fail!(name.at, "'{text}' : syntax error, expected a layout qualifier");
            }
            let value = if self.accept("=") { Some(self.conditional()?) } else { None };
            into.push(LayoutEntry { name, value });
            if !self.accept(",") {
                self.expect(")")?;
                return Ok(());
            }
        }
    }

    /// The qualifiers before a type, in any order.
    fn qualifiers(&mut self) -> Result<Qualifiers<'a>> {
        let mut q = Qualifiers {
            at: self.name(),
            storage: None,
            invariant: false,
            precise: false,
            centroid: false,
            sample: false,
            patch: false,
            interpolation: None,
            layout: Vec::new(),
            memory: Memory::default(),
            first_memory: "",
            subroutine: None,
        };
        while self.ident(0) {
            let Name { text, at } = self.name();
            let keyword = self.language.keyword(text);
            let global = self.language.has(Feature::InOut);
            let storage = match text {
                "const" => Some(Storage::Const),
                "attribute" => Some(Storage::Attribute),
                "uniform" => Some(Storage::Uniform),
                "varying" => Some(Storage::Varying),
                "buffer" if keyword => Some(Storage::Buffer),
                "shared" if keyword => Some(Storage::Shared),
                "in" if global => Some(Storage::In),
                "out" if global => Some(Storage::Out),
                _ => None,
            };
            // GL_EXT_gpu_shader4's `varying out`: a fragment stage's own output.
            if q.storage == Some(Storage::Varying) && matches!(text, "in" | "out")
                && self.language.extension("GL_EXT_gpu_shader4")
            {
                if text == "out" { q.storage = Some(Storage::Out); }
                self.at += 1;
                continue;
            }
            if storage.is_some() {
                if q.storage.is_some() {
                    fail!(at, "'{text}' : only one storage qualifier is allowed");
                }
                q.storage = storage;
                self.at += 1;
                continue;
            }
            if !keyword {
                break;
            }
            let interpolation = match text {
                "flat" => Some(Interpolation::Flat),
                "smooth" => Some(Interpolation::Smooth),
                "noperspective" => Some(Interpolation::NoPerspective),
                _ => None,
            };
            if let Some(memory) = MEMORY.iter().position(|one| *one == text) {
                if q.memory.0 == 0 {
                    q.first_memory = MEMORY[memory];
                }
                q.memory.0 |= 1 << memory;
            } else if interpolation.is_some() {
                if q.interpolation.is_some() {
                    fail!(at, "'{text}' : only one interpolation qualifier is allowed");
                }
                q.interpolation = interpolation;
            } else {
                match text {
                    "invariant" => q.invariant = true,
                    "precise" => q.precise = true,
                    "centroid" => q.centroid = true,
                    "sample" => q.sample = true,
                    "patch" => q.patch = true,
                    "lowp" | "mediump" | "highp" => (),
                    "layout" => {
                        self.at += 1;
                        self.layout(&mut q.layout)?;
                        continue;
                    }
                    "subroutine" => {
                        self.at += 1;
                        let mut types = Vec::new();
                        if self.accept("(") {
                            types = self.names()?;
                            self.expect(")")?;
                        }
                        q.subroutine = Some(types);
                        continue;
                    }
                    "inout" if global => {
                        fail!(at, "'inout' : only allowed on a function parameter")
                    }
                    _ => break,
                }
            }
            self.at += 1;
        }
        Ok(q)
    }

    fn arrays(&mut self) -> Result<Dims<'a>> {
        let mut dims = Vec::new();
        while self.is("[") {
            let at = self.expect("[")?;
            if !dims.is_empty() && !self.language.has(Feature::ArraysOfArrays) {
                fail!(at, "'[' : arrays of arrays need version 430");
            }
            if self.accept("]") {
                dims.push(None);
                continue;
            }
            dims.push(Some(self.conditional()?));
            self.expect("]")?;
        }
        Ok(dims)
    }

    fn type_spec(&mut self) -> Result<TypeSpec<'a>> {
        while PRECISIONS.contains(&self.text(0)) {
            self.at += 1;
        }
        let at = self.name();
        if self.unsigned_int(0) {
            self.at += 2;
            return Ok(TypeSpec { at, kind: Spec::Basic(super::types::UINT), arrays: self.arrays()? });
        }
        if self.accept("struct") {
            let made = self.deeper(|p| p.struct_rest(at.at))?;
            return Ok(TypeSpec { at, kind: Spec::Struct(made), arrays: self.arrays()? });
        }
        let Name { text, at: pos } = at;
        let named = self.ident(0);
        self.at += 1;
        if !named {
            fail!(pos, "'{}' : syntax error, expected a type", shown(text));
        }
        let kind = match basic_type(text) {
            Some((basic, _)) if self.language.names_type(text) => Spec::Basic(basic),
            _ if self.structs.contains(&text) => Spec::Named(text),
            _ if self.language.reserved(text) => fail!(pos, "'{text}' : reserved word"),
            _ => fail!(pos, "'{text}' : syntax error, expected a type"),
        };
        Ok(TypeSpec { at, kind, arrays: self.arrays()? })
    }

    fn struct_rest(&mut self, at: Pos) -> Result<StructDef<'a>> {
        let named = self.ident(0);
        let name = if named { Some(self.identifier()?.text) } else { None };
        self.structs.extend(name);
        self.expect("{")?;
        let mut members = Vec::new();
        while !self.accept("}") {
            self.unfinished()?;
            let qualifiers = self.qualifiers()?;
            let q = &qualifiers;
            if q.storage.is_some()
                || q.invariant
                || !q.layout.is_empty()
                || q.interpolation.is_some()
                || q.centroid
                || q.memory.0 != 0
            {
                fail!(q.at.at, "'{}' : a struct member takes no qualifier", q.at.text);
            }
            members.push(self.member(qualifiers)?);
        }
        if members.is_empty() {
            fail!(at, "'struct' : a struct needs at least one member");
        }
        Ok(StructDef { name, members })
    }

    /// An error at the end of the shader, where more was to come.
    fn unfinished(&self) -> Result<()> {
        if self.peek().kind == Kind::End {
            fail!(self.peek().at, "'end of shader' : syntax error, expected '}}'");
        }
        Ok(())
    }

    fn member(&mut self, qualifiers: Qualifiers<'a>) -> Result<Member<'a>> {
        let ty = self.type_spec()?;
        let mut declarators = Vec::new();
        loop {
            declarators.push(self.declarator()?);
            if !self.accept(",") {
                self.expect(";")?;
                return Ok(Member { qualifiers, ty, declarators });
            }
        }
    }

    fn declarator(&mut self) -> Result<Declarator<'a>> {
        Ok(Declarator { name: self.identifier()?, arrays: self.arrays()?, initializer: None })
    }

    // Expressions.

    fn expression(&mut self) -> Result<Expr<'a>> {
        let at = self.peek().at;
        let first = self.assignment()?;
        if !self.is(",") {
            return Ok(first);
        }
        let mut all = vec![first];
        while self.accept(",") {
            all.push(self.assignment()?);
        }
        self.made(at, Node::Sequence(all))
    }

    fn assignment(&mut self) -> Result<Expr<'a>> {
        let at = self.peek().at;
        let target = self.conditional()?;
        let op = match self.text(0).strip_suffix('=') {
            Some("") => None,
            Some("!" | "=" | "<" | ">") | None => return Ok(target),
            Some(op) => Op::named(op),
        };
        self.at += 1;
        let value = self.deeper(Self::assignment)?;
        self.made(at, Node::Assign(op, Box::new(target), Box::new(value)))
    }

    fn conditional(&mut self) -> Result<Expr<'a>> {
        let at = self.peek().at;
        let test = self.binary(1)?;
        if !self.accept("?") {
            return Ok(test);
        }
        let then = self.deeper(Self::expression)?;
        self.expect(":")?;
        let otherwise = self.deeper(Self::assignment)?;
        self.made(at, Node::Conditional(Box::new(test), Box::new(then), Box::new(otherwise)))
    }

    fn binary(&mut self, minimum: u8) -> Result<Expr<'a>> {
        let mut left = self.unary()?;
        loop {
            let Name { text, at } = self.name();
            let level = precedence(text);
            let (true, Some(op)) = (level >= minimum, Op::named(text)) else {
                return Ok(left);
            };
            self.at += 1;
            let right = self.binary(level + 1)?;
            left = self.made(at, Node::Binary(op, Box::new(left), Box::new(right)))?;
        }
    }

    fn unary(&mut self) -> Result<Expr<'a>> {
        let Name { text, at } = self.name();
        if matches!(text, "+" | "-" | "!" | "~" | "++" | "--") {
            if let Some(op) = Op::named(text) {
                self.at += 1;
                let operand = self.deeper(Self::unary)?;
                return self.made(at, Node::Unary(op, Box::new(operand)));
            }
        }
        let first = self.deeper(Self::primary)?;
        self.postfix(first)
    }

    fn postfix(&mut self, mut operand: Expr<'a>) -> Result<Expr<'a>> {
        loop {
            let at = self.peek().at;
            let object = Box::new(operand);
            let (at, node) = if self.accept("[") {
                let index = self.deeper(Self::expression)?;
                self.expect("]")?;
                (at, Node::Index(object, Box::new(index)))
            } else if self.accept(".") {
                let Name { text, at } = self.name();
                if !self.ident(0) {
                    fail!(at, "'{text}' : syntax error, expected a field");
                }
                self.at += 1;
                if text == "length" && self.accept("(") {
                    self.expect(")")?;
                    (at, Node::Length(object))
                } else {
                    (at, Node::Field(object, text))
                }
            } else if self.accept("++") {
                (at, Node::Postfix(Op::Inc, object))
            } else if self.accept("--") {
                (at, Node::Postfix(Op::Dec, object))
            } else {
                return Ok(*object);
            };
            operand = self.made(at, node)?;
        }
    }

    fn arguments(&mut self) -> Result<Vec<Expr<'a>>> {
        self.expect("(")?;
        let mut args = Vec::new();
        if self.accept(")") {
            return Ok(args);
        }
        // `f(void)` is a call with no arguments.
        if self.is("void") && self.text(1) == ")" {
            self.at += 2;
            return Ok(args);
        }
        loop {
            args.push(self.assignment()?);
            if !self.accept(",") {
                self.expect(")")?;
                return Ok(args);
            }
        }
    }

    fn primary(&mut self) -> Result<Expr<'a>> {
        let Name { text, at } = self.name();
        let literal = match self.peek().kind {
            Kind::Int => Some(self.int_literal(text, at)?),
            Kind::Float => Some(self.float_literal(text, at)?),
            _ if text == "true" || text == "false" => Some(Literal::Bool(text == "true")),
            _ => None,
        };
        if let Some(literal) = literal {
            self.at += 1;
            return self.made(at, Node::Literal(literal));
        }
        if self.accept("(") {
            let inner = self.expression()?;
            self.expect(")")?;
            return Ok(inner);
        }
        if self.ident(0) {
            if self.starts_type(0) && text != "struct" {
                let spec = self.type_spec()?;
                if !self.is("(") {
                    fail!(
                        self.peek().at,
                        "'{}' : syntax error, a type name is not a value",
                        self.text(0)
                    );
                }
                let args = self.arguments()?;
                return self.made(at, Node::Construct(spec, args));
            }
            if !self.language.keyword(text) {
                if self.language.reserved(text) {
                    fail!(at, "'{text}' : reserved word");
                }
                self.at += 1;
                if self.is("(") {
                    let args = self.arguments()?;
                    return self.made(at, Node::Call(text, args));
                }
                return self.made(at, Node::Name(text));
            }
        }
        fail!(at, "'{}' : syntax error", shown(text))
    }

    fn int_literal(&self, text: &str, at: Pos) -> Result<Literal> {
        let digits = text.trim_end_matches(['u', 'U']);
        let unsigned = digits.len() != text.len();
        if unsigned && !self.language.has(Feature::Uint) {
            fail!(at, "'{text}' : an unsigned literal needs version 130");
        }
        let value = integer(digits).unwrap_or(f64::MAX);
        if value > u32::MAX as f64 {
            fail!(at, "'{text}' : integer constant overflow");
        }
        let value = value as u32;
        Ok(if unsigned { Literal::Uint(value) } else { Literal::Int(value as i32) })
    }

    fn float_literal(&self, text: &str, at: Pos) -> Result<Literal> {
        let (digits, double) = float(text).unwrap_or(("0", false));
        if double && !self.language.has(Feature::Double) {
            fail!(at, "'{text}' : a double literal needs version 400");
        }
        if !double && digits.len() != text.len() && !self.language.has(Feature::InOut) {
            fail!(at, "'{text}' : a float suffix needs version 130");
        }
        let value: f64 = digits.parse().unwrap_or(0.);
        Ok(if double { Literal::Double(value) } else { Literal::Float(value as f32) })
    }

    /// An initializer: an expression, or from 4.20 a list of them in braces.
    fn initializer(&mut self) -> Result<Expr<'a>> {
        if !self.is("{") {
            return self.assignment();
        }
        self.deeper(|p| {
            let at = p.peek().at;
            if !p.language.has(Feature::ShadingLanguage420Pack) {
                fail!(at, "'{{' : an initializer list needs version 420");
            }
            p.expect("{")?;
            let mut items = Vec::new();
            while !p.is("}") {
                items.push(p.initializer()?);
                if !p.accept(",") {
                    break;
                }
            }
            p.expect("}")?;
            if items.is_empty() {
                fail!(at, "'{{' : an initializer list cannot be empty");
            }
            p.made(at, Node::List(items))
        })
    }

    // Declarations.

    fn variables(&mut self, ty: TypeSpec<'a>, q: Qualifiers<'a>, at: Pos) -> Result<Decl<'a>> {
        let mut declarators = Vec::new();
        if !self.is(";") {
            loop {
                let mut one = self.declarator()?;
                if self.accept("=") {
                    one.initializer = Some(self.initializer()?);
                }
                declarators.push(one);
                if !self.accept(",") {
                    break;
                }
            }
        }
        self.expect(";")?;
        Ok(Decl::Variables(Variables { at, qualifiers: q, ty, declarators }))
    }

    fn block_rest(&mut self, qualifiers: Qualifiers<'a>, at: Pos) -> Result<Decl<'a>> {
        let name = self.identifier()?;
        self.expect("{")?;
        let mut members = Vec::new();
        while !self.accept("}") {
            self.unfinished()?;
            let own = self.qualifiers()?;
            if self.is("struct") {
                fail!(
                    self.peek().at,
                    "'struct' : a structure cannot be defined in a block"
                );
            }
            members.push(self.member(own)?);
        }
        let instance = if self.is(";") { None } else { Some(self.declarator()?) };
        self.expect(";")?;
        Ok(Decl::Block(Block { at, qualifiers, name, members, instance }))
    }

    /// Whether the next tokens declare something: a constructor starts with a type too.
    fn starts_declaration(&self) -> bool {
        if self.qualifier_word(0) || self.is("struct") || self.is("precision") {
            return true;
        }
        if !self.starts_type(0) || self.text(1) == "(" {
            return false;
        }
        if self.text(1) != "[" {
            return true;
        }
        // `float[2] a` declares; `float[2](...)` constructs.
        let mut depth = 0;
        for k in 1.. {
            if self.ahead(k).kind == Kind::End {
                break;
            }
            match self.text(k) {
                "[" => depth += 1,
                "]" => {
                    depth -= 1;
                    if depth == 0 && self.text(k + 1) != "[" {
                        return self.text(k + 1) != "(";
                    }
                }
                _ => (),
            }
        }
        false
    }

    /// `invariant a, b;`: a qualifier given to names declared before.
    fn starts_requalification(&self) -> bool {
        (self.is("invariant") || self.is_word("precise"))
            && self.ident(1)
            && !self.starts_type(1)
            && !self.qualifier_word(1)
    }

    fn requalified(&mut self, invariant: bool, at: Pos) -> Result<Decl<'a>> {
        let names = self.names()?;
        self.expect(";")?;
        Ok(if invariant { Decl::Invariant(at, names) } else { Decl::Precise(names) })
    }

    /// What is the same of a declaration in a function and outside: all up to its type.
    fn declaration_start(
        &mut self,
        block: fn(&Self, &Qualifiers) -> bool,
    ) -> Result<core::result::Result<Decl<'a>, Qualifiers<'a>>> {
        let at = self.peek().at;
        if self.accept("precision") {
            let precision = self.text(0);
            if !PRECISIONS.contains(&precision) {
                fail!(self.peek().at, "'{precision}' : syntax error, expected a precision");
            }
            self.at += 1;
            self.type_spec()?;
            self.expect(";")?;
            return Ok(Ok(Decl::Empty));
        }
        if self.starts_requalification() {
            let invariant = self.next().1 == "invariant";
            return Ok(Ok(self.requalified(invariant, at)?));
        }
        let q = self.qualifiers()?;
        // `layout(std140) uniform;`, `layout(triangles) in;`: defaults.
        if self.is(";") && (!q.layout.is_empty() || q.storage.is_some()) {
            self.at += 1;
            return Ok(Ok(Decl::Defaults(at, q)));
        }
        if self.ident(0) && self.text(1) == "{" && block(self, &q) {
            return Ok(Ok(self.block_rest(q, at)?));
        }
        // `invariant gl_Position;` after other qualifiers names a variable.
        if (q.invariant || q.precise)
            && q.storage.is_none()
            && self.ident(0)
            && !self.starts_type(0)
            && matches!(self.text(1), ";" | ",")
        {
            return Ok(Ok(self.requalified(q.invariant, at)?));
        }
        Ok(Err(q))
    }

    fn local(&mut self) -> Result<Decl<'a>> {
        let at = self.peek().at;
        let started = self.declaration_start(|p, q| {
            let other = matches!(
                q.storage,
                Some(Storage::Const | Storage::Attribute | Storage::Varying)
            );
            q.storage.is_some() && (!p.starts_type(0) || !other)
        })?;
        match started {
            Ok(decl) => Ok(decl),
            Err(q) => {
                let ty = self.type_spec()?;
                self.variables(ty, q, at)
            }
        }
    }

    fn external(&mut self) -> Result<Decl<'a>> {
        let at = self.peek().at;
        let started = self.declaration_start(|p, q| {
            !matches!(q.storage, None | Some(Storage::Const)) && !p.language.keyword(p.text(0))
        })?;
        let q = match started {
            Ok(decl) => return Ok(decl),
            Err(q) => q,
        };
        let ty = self.type_spec()?;
        if !(self.ident(0) && self.text(1) == "(") || q.storage.is_some() || q.invariant {
            return self.variables(ty, q, at);
        }
        let name = self.identifier()?;
        let params = self.parameters()?;
        let body = if self.is("{") {
            Some(self.block()?)
        } else {
            self.expect(";")?;
            None
        };
        if q.subroutine.as_ref().is_some_and(Vec::is_empty) && body.is_none() {
            // A subroutine type's name is a type a subroutine uniform declares.
            self.structs.push(name.text);
        }
        Ok(Decl::Function(Function { name, returns: ty, params, body, qualifiers: q }))
    }

    fn parameters(&mut self) -> Result<Vec<Param<'a>>> {
        self.expect("(")?;
        let mut params = Vec::new();
        if self.is("void") && self.text(1) == ")" {
            self.at += 1;
        }
        if self.accept(")") {
            return Ok(params);
        }
        loop {
            params.push(self.parameter()?);
            if !self.accept(",") {
                self.expect(")")?;
                return Ok(params);
            }
        }
    }

    fn parameter(&mut self) -> Result<Param<'a>> {
        let at = self.peek().at;
        let mut constant = false;
        let mut direction = None;
        let mut memory = Memory::default();
        let mut first_memory = "";
        loop {
            let Name { text, at } = self.name();
            let keyword = self.language.keyword(text);
            let asked = match text {
                "in" => Some(Direction::In),
                "out" => Some(Direction::Out),
                "inout" => Some(Direction::InOut),
                _ => None,
            };
            if asked.is_some() {
                if direction.is_some() {
                    fail!(at, "'{text}' : only one parameter direction is allowed");
                }
                direction = asked;
            } else if text == "const" {
                constant = true;
            } else if let Some(k) = MEMORY.iter().position(|one| *one == text && keyword) {
                if memory.0 == 0 {
                    first_memory = MEMORY[k];
                }
                memory.0 |= 1 << k;
            } else if !(PRECISIONS.contains(&text) || (text == "precise" && keyword)) {
                break;
            }
            self.at += 1;
        }
        let ty = self.type_spec()?;
        let named = self.ident(0) && !self.language.keyword(self.text(0));
        let name = if named { Some(self.identifier()?.text) } else { None };
        let arrays = if named { self.arrays()? } else { Vec::new() };
        let direction = direction.unwrap_or(Direction::In);
        Ok(Param { at, name, ty, arrays, direction, constant, memory, first_memory })
    }

    // Statements.

    fn block(&mut self) -> Result<Vec<Stmt<'a>>> {
        self.expect("{")?;
        let mut body = Vec::new();
        while !self.accept("}") {
            self.unfinished()?;
            body.push(self.statement()?);
        }
        Ok(body)
    }

    fn body(&mut self) -> Result<Box<Stmt<'a>>> {
        Ok(Box::new(self.statement()?))
    }

    fn statement(&mut self) -> Result<Stmt<'a>> {
        let at = self.peek().at;
        let kind = self.deeper(Self::statement_kind)?;
        Ok(Stmt { at, kind })
    }

    fn in_parens(&mut self) -> Result<Expr<'a>> {
        self.expect("(")?;
        let inner = self.expression()?;
        self.expect(")")?;
        Ok(inner)
    }

    fn ended(&mut self, kind: StmtKind<'a>) -> Result<StmtKind<'a>> {
        self.expect(";")?;
        Ok(kind)
    }

    fn statement_kind(&mut self) -> Result<StmtKind<'a>> {
        let text = self.text(0);
        if text == "{" {
            return Ok(StmtKind::Block(self.block()?));
        }
        let later = matches!(text, "switch" | "case" | "default");
        if !later || self.language.keyword(text) {
            self.at += 1;
            match text {
                ";" => return Ok(StmtKind::Empty),
                "if" => {
                    let test = self.in_parens()?;
                    let then = self.body()?;
                    let otherwise = if self.accept("else") { Some(self.body()?) } else { None };
                    return Ok(StmtKind::If(test, then, otherwise));
                }
                "while" => {
                    self.expect("(")?;
                    let test = self.test()?;
                    self.expect(")")?;
                    return Ok(StmtKind::While(test, self.body()?));
                }
                "do" => {
                    let body = self.body()?;
                    self.expect("while")?;
                    let test = self.in_parens()?;
                    return self.ended(StmtKind::Do(body, test));
                }
                "for" => return self.for_rest(),
                "switch" => {
                    let test = self.in_parens()?;
                    return Ok(StmtKind::Switch(test, self.block()?));
                }
                "case" => {
                    let value = self.expression()?;
                    self.expect(":")?;
                    return Ok(StmtKind::Case(value));
                }
                "default" => {
                    self.expect(":")?;
                    return Ok(StmtKind::Default);
                }
                "return" => {
                    let value = if self.is(";") { None } else { Some(self.expression()?) };
                    return self.ended(StmtKind::Return(value));
                }
                "break" => return self.ended(StmtKind::Break),
                "continue" => return self.ended(StmtKind::Continue),
                "discard" => return self.ended(StmtKind::Discard),
                _ => self.at -= 1,
            }
        }
        if self.starts_declaration() {
            return Ok(StmtKind::Declaration(self.local()?));
        }
        let value = self.expression()?;
        self.ended(StmtKind::Expr(value))
    }

    fn for_rest(&mut self) -> Result<StmtKind<'a>> {
        self.expect("(")?;
        let at = self.peek().at;
        let init = if self.accept(";") {
            StmtKind::Empty
        } else if self.starts_declaration() {
            StmtKind::Declaration(self.local()?)
        } else {
            let value = self.expression()?;
            self.ended(StmtKind::Expr(value))?
        };
        let init = Box::new(Stmt { at, kind: init });
        let test = if self.is(";") { None } else { Some(self.test()?) };
        self.expect(";")?;
        let update = if self.is(")") { None } else { Some(self.expression()?) };
        self.expect(")")?;
        Ok(StmtKind::For(init, test, update, self.body()?))
    }

    /// A condition, which may declare its variable.
    fn test(&mut self) -> Result<Test<'a>> {
        if !self.starts_declaration() {
            return Ok(Test::Expr(self.expression()?));
        }
        let at = self.peek().at;
        let ty = self.type_spec()?;
        let name = self.identifier()?;
        self.expect("=")?;
        Ok(Test::Declares { at, ty, name, value: self.assignment()? })
    }
}
