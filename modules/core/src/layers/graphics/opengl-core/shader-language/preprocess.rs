/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The GLSL preprocessor (section 3.3): a shader's strings into the tokens the parser reads.
//!
//! Unlike C's: the strings are one text, and a token keeps the string and the line it came
//! from; `#version` comes first; names that start with `GL_` are the implementation's; there is
//! no `#`. An unknown identifier in `#if` is an error of the specification's and zero to the
//! drivers of the desktop, as it is here; `##` they have too. OpenGL ES has neither.

use super::prelude::*;
use super::versions::{self, Profile};
use alloc::collections::{BTreeMap, VecDeque};

/// Where a token stands, as an info log names it: the string and the line in it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Pos {
    pub string: i64,
    pub line: i64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Ident,
    Int,
    Float,
    Punct,
    End,
}

/// A token by its place in `Preprocessed::text`.
#[derive(Clone, Copy, Debug)]
pub struct Token {
    pub kind: Kind,
    start: usize,
    len: usize,
    pub at: Pos,
}

pub struct Diagnostic {
    pub error: bool,
    pub at: Pos,
    pub message: String,
}

pub struct Preprocessed {
    text: String,
    /// Ends in an `End` token.
    pub tokens: Vec<Token>,
    /// The desktop version it is read as, and the number `__VERSION__` is: another for OpenGL ES.
    pub version: u32,
    named: u32,
    pub profile: Option<Profile>,
    /// The extensions `#extension` named, and whether each is on.
    pub extensions: Vec<(&'static str, bool)>,
    pub diagnostics: Vec<Diagnostic>,
}

impl Preprocessed {
    pub fn text(&self, token: Token) -> &str {
        &self.text[token.start..token.start + token.len]
    }
}

/// Every desktop version of the language.
pub const VERSIONS: [u32; 13] =
    [110, 120, 130, 140, 150, 330, 400, 410, 420, 430, 440, 450, 460];

/// Longest first, so that a match is the longest one.
const PUNCTUATORS: [&str; 48] = [
    "<<=", ">>=", "...", "##", "++", "--", "<=", ">=", "==", "!=", "&&", "||", "^^", "+=", "-=", "*=",
    "/=", "%=", "&=", "|=", "^=", "<<", ">>", "(", ")", "[", "]", "{", "}", ".", ",", ";", ":",
    "?", "=", "+", "-", "*", "/", "%", "<", ">", "!", "~", "&", "|", "^", "#",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum RawKind {
    Ident,
    Number,
    Punct,
    Other,
}

#[derive(Clone, Copy)]
struct Raw {
    kind: RawKind,
    /// The name of a macro met inside its own expansion, which never expands again.
    painted: bool,
    start: usize,
    len: usize,
    at: Pos,
}

struct Macro {
    params: Option<Vec<Raw>>,
    body: Vec<Raw>,
    predefined: bool,
}

/// The macros being expanded around a token.
struct Hidden<'a> {
    name: &'a str,
    outer: Option<&'a Hidden<'a>>,
}

fn hides(mut hidden: Option<&Hidden>, name: &str) -> bool {
    while let Some(one) = hidden {
        if one.name == name {
            return true;
        }
        hidden = one.outer;
    }
    false
}

struct Condition {
    active: bool,
    taken: bool,
    saw_else: bool,
    at: Pos,
}

fn ident_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn ident_part(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn digits(text: &str) -> usize {
    text.bytes().take_while(u8::is_ascii_digit).count()
}

/// The number of an integer literal without a suffix, by its prefix; None where it is none.
pub fn integer(text: &str) -> Option<f64> {
    let (radix, body) = match text.as_bytes() {
        [b'0', b'x' | b'X', _, ..] => (16, &text[2..]),
        [b'0', _, ..] => (8, &text[1..]),
        [] => return None,
        _ => (10, text),
    };
    body.chars().try_fold(0., |value, c| Some(value * radix as f64 + c.to_digit(radix)? as f64))
}

fn is_integer(text: &str) -> bool {
    integer(text.strip_suffix(['u', 'U']).unwrap_or(text)).is_some()
}

/// The number a float literal is, its suffix left out; None where it is none.
pub fn float(text: &str) -> Option<(&str, bool)> {
    let whole = digits(text);
    let mut at = whole;
    let mut pointed = false;
    if text[at..].starts_with('.') {
        let fraction = digits(&text[at + 1..]);
        if whole + fraction == 0 {
            return None;
        }
        pointed = true;
        at += 1 + fraction;
    }
    let mut powered = false;
    if text[at..].starts_with(['e', 'E']) {
        let sign = text[at + 1..].starts_with(['+', '-']) as usize;
        let power = digits(&text[at + 1 + sign..]);
        if power > 0 {
            powered = true;
            at += 1 + sign + power;
        }
    }
    if !(pointed || (powered && whole > 0)) {
        return None;
    }
    match &text[at..] {
        "" | "f" | "F" => Some((&text[..at], false)),
        "lf" | "LF" => Some((&text[..at], true)),
        _ => None,
    }
}

/// The decimal number a directive's integer starts with.
fn decimal(text: &str) -> i64 {
    text[..digits(text)].parse().unwrap_or(i64::MAX / 4)
}

/// A number made the 32-bit one it stands for in `#if`.
fn to_int(value: f64) -> i32 {
    if value < 9e15 { value as i64 as i32 } else { 0 }
}

struct Preprocessor<'a> {
    /// The source with its comments and joined line ends made spaces, a byte for a byte; what
    /// macros make of their own (`__LINE__`) is added at its end.
    text: String,
    source: &'a str,
    /// Where each string starts.
    starts: Vec<usize>,
    /// The end of the source in `text`, and where the next line begins.
    end: usize,
    next: usize,
    /// The place asked last: the lines are read in order, so this walks the text once.
    walked: (usize, usize, i64),
    macros: BTreeMap<Box<str>, Macro>,
    supported: &'a [&'static str],
    out: Preprocessed,
    version_seen: bool,
    anything_seen: bool,
    /// What `#line` adds to a line's own number, and the string it names.
    line_shift: i64,
    string: Option<i64>,
    conditions: Vec<Condition>,
    depth: u32,
    /// The tokens macros were expanded from and to, and whether that was too much.
    spent: usize,
    overdone: bool,
}

/// The most tokens macros inside macros are expanded from and to, together.
const TOKENS: usize = 500_000;

/// The tokens of a shader's strings; `supported` are the extensions `#extension` may name.
pub fn preprocess(
    source: &str,
    lengths: &[usize],
    versions: &[u32],
    supported: &[&'static str],
) -> Preprocessed {
    // A carriage return alone ends a line too.
    let ended;
    let source = if lone_return(source).next().is_some() {
        let mut bytes = source.as_bytes().to_vec();
        lone_return(source).for_each(|at| bytes[at] = b'\n');
        ended = String::from_utf8(bytes).unwrap_or_default();
        &*ended
    } else {
        source
    };
    let mut starts = Vec::new();
    let mut at = 0;
    for length in lengths {
        starts.push(at);
        at += length;
    }
    // From 4.20 a backslash joins a comment's line too: what follows is the comment's.
    let joins = |text: &str| {
        let mut words = text.trim_start().strip_prefix('#')?.split_ascii_whitespace();
        let named = words.next()? == "version";
        let number = decimal(words.next()?);
        Some(named && (number >= 420 || (300..330).contains(&number)))
    };
    let (mut text, mut unterminated) = blank(source);
    if joins(&text) == Some(true) && source.contains('\\') {
        (text, unterminated) = blank(&join(source));
    }
    let mut p = Preprocessor {
        end: text.len(),
        text,
        source,
        starts,
        next: 0,
        walked: (0, 0, 1),
        macros: BTreeMap::new(),
        supported,
        out: Preprocessed {
            text: String::new(),
            tokens: Vec::new(),
            version: 110,
            named: 110,
            profile: None,
            extensions: Vec::new(),
            diagnostics: Vec::new(),
        },
        version_seen: false,
        anything_seen: false,
        line_shift: 0,
        string: None,
        conditions: Vec::new(),
        depth: 0,
        spent: 0,
        overdone: false,
    };
    p.walked.1 = p.settle(0, 0);
    if let Some(at) = unterminated {
        let at = p.origin(at);
        p.error(at, "unterminated comment".into());
    }
    // Their values are made where they are expanded.
    for name in ["__VERSION__", "__LINE__", "__FILE__"] {
        p.macros.insert(name.into(), Macro { params: None, body: Vec::new(), predefined: true });
    }
    p.name_extensions(false);
    p.lines(versions);
    p.out.text = p.text;
    p.out
}

/// Where a carriage return stands with no line feed after it.
fn lone_return(source: &str) -> impl Iterator<Item = usize> + '_ {
    let bytes = source.as_bytes();
    source.match_indices('\r').map(|(at, _)| at).filter(|at| bytes.get(at + 1) != Some(&b'\n'))
}

/// The text with comments and a backslash that ends a line made spaces, and where a comment
/// without an end starts. The newlines of a block comment stay.
fn blank(source: &str) -> (String, Option<usize>) {
    let mut out = String::with_capacity(source.len() + 32);
    let mut unterminated = None;
    let mut at = 0;
    while let Some(found) = source[at..].find('/') {
        let start = at + found;
        let rest = &source[start..];
        let end = if rest.starts_with("//") {
            rest.find('\n').unwrap_or(rest.len())
        } else if rest.starts_with("/*") {
            rest[2..].find("*/").map_or_else(
                || {
                    unterminated = Some(start);
                    rest.len()
                },
                |end| end + 4,
            )
        } else {
            out.push_str(&source[at..=start]);
            at = start + 1;
            continue;
        };
        out.push_str(&source[at..start]);
        out.extend(rest.bytes().take(end).map(|b| if b == b'\n' { '\n' } else { ' ' }));
        at = start + end;
    }
    out.push_str(&source[at..]);
    (join(&out), unterminated)
}

/// The text with a backslash that ends a line made spaces, the line's end with it: as Windows
/// writes one too.
fn join(source: &str) -> String {
    let mut joined = source.replace("\\\r\n", "   ").replace("\\\n", "  ");
    if joined.ends_with('\\') {
        joined.pop();
        joined.push(' ');
    }
    joined
}

impl Preprocessor<'_> {
    /// The last string that starts at a place or before it.
    fn settle(&self, at: usize, mut string: usize) -> usize {
        while self.starts.get(string + 1).is_some_and(|&start| start <= at) {
            string += 1;
        }
        string
    }

    fn origin(&mut self, offset: usize) -> Pos {
        let (mut at, mut string, mut line) = self.walked;
        if offset < at {
            (at, string, line) = (0, self.settle(0, 0), 1);
        }
        let bytes = self.source.as_bytes();
        while at < offset {
            if bytes[at] == b'\n' {
                line += 1;
            }
            at += 1;
            let next = self.settle(at, string);
            if next != string {
                string = next;
                line = 1;
            }
        }
        self.walked = (at, string, line);
        Pos { string: string as i64, line }
    }

    fn error(&mut self, at: Pos, message: String) {
        self.out.diagnostics.push(Diagnostic { error: true, at, message });
    }

    fn warning(&mut self, at: Pos, message: String) {
        self.out.diagnostics.push(Diagnostic { error: false, at, message });
    }

    fn str(&self, token: Raw) -> &str {
        &self.text[token.start..token.start + token.len]
    }

    fn is(&self, token: Option<&Raw>, text: &str) -> bool {
        token.is_some_and(|&token| self.str(token) == text)
    }

    /// The next line's tokens, None past the last line.
    fn line(&mut self) -> Option<Vec<Raw>> {
        if self.next > self.end {
            return None;
        }
        let start = self.next;
        let end = self.text[start..self.end].find('\n').map_or(self.end, |n| start + n);
        self.next = end + 1;
        let mut tokens = Vec::new();
        let mut at = start;
        while at < end {
            let bytes = &self.text.as_bytes()[at..end];
            let first = bytes[0];
            let second = bytes.get(1).copied().unwrap_or(0);
            if matches!(first, b' ' | b'\t' | b'\r' | 0x0b | 0x0c) {
                at += 1;
                continue;
            }
            let (kind, len) = if ident_start(first) {
                (RawKind::Ident, bytes.iter().take_while(|&&b| ident_part(b)).count())
            } else if first.is_ascii_digit() || (first == b'.' && second.is_ascii_digit()) {
                // Digits, letters, dots and the sign of an exponent, told apart later.
                let hex = first == b'0' && matches!(second, b'x' | b'X');
                let mut len = 1;
                while let Some(&b) = bytes.get(len) {
                    let sign = matches!(b, b'+' | b'-')
                        && matches!(bytes[len - 1], b'e' | b'E')
                        && !(hex && len >= 2);
                    if !(ident_part(b) || b == b'.' || sign) {
                        break;
                    }
                    len += 1;
                }
                (RawKind::Number, len)
            } else {
                let rest = &self.text[at..end];
                match PUNCTUATORS.iter().find(|one| rest.starts_with(**one)) {
                    Some(found) => (RawKind::Punct, found.len()),
                    None => (RawKind::Other, rest.chars().next().map_or(1, char::len_utf8)),
                }
            };
            let mut pos = self.origin(at);
            pos.string = self.string.unwrap_or(pos.string);
            pos.line += self.line_shift;
            tokens.push(Raw { kind, painted: false, start: at, len, at: pos });
            at += len;
        }
        Some(tokens)
    }

    /// The next line that has tokens, for a macro whose arguments go on; None at a directive.
    fn more(&mut self) -> Option<Vec<Raw>> {
        loop {
            let start = self.next;
            let tokens = self.line()?;
            if self.is(tokens.first(), "#") {
                self.next = start;
                return None;
            }
            if !tokens.is_empty() {
                return Some(tokens);
            }
        }
    }

    /// A token of a macro's own making.
    fn made(&mut self, number: i64, at: Pos) -> Raw {
        let start = self.text.len();
        let _ = write!(self.text, "{number}");
        let len = self.text.len() - start;
        Raw { kind: RawKind::Number, painted: false, start, len, at }
    }

    /// Tokens with their macros expanded; `lines` lets a call's arguments go past the line.
    fn expand(&mut self, tokens: Vec<Raw>, hidden: Option<&Hidden>, lines: bool) -> Vec<Raw> {
        // A few macros naming one another make more tokens than there is memory for.
        if self.depth > 0 {
            self.spent += tokens.len();
        }
        let wrong = if self.depth == super::DEPTH {
            "macros are nested too deeply"
        } else if self.spent > TOKENS {
            "macros expand too deeply"
        } else {
            self.depth += 1;
            let out = self.expanded(tokens, hidden, lines);
            self.depth -= 1;
            if self.depth > 0 {
                self.spent += out.len();
            }
            return out;
        };
        if let (Some(&first), false) = (tokens.first(), self.overdone) {
            self.overdone = true;
            self.error(first.at, wrong.into());
        }
        Vec::new()
    }

    fn expanded(&mut self, tokens: Vec<Raw>, hidden: Option<&Hidden>, lines: bool) -> Vec<Raw> {
        let mut out = Vec::with_capacity(tokens.len());
        let mut queue = VecDeque::from(tokens);
        while let Some(token) = queue.pop_front() {
            if token.kind != RawKind::Ident || token.painted {
                out.push(token);
                continue;
            }
            let number = match self.str(token) {
                "__LINE__" => Some(token.at.line),
                "__VERSION__" => Some(self.out.named as i64),
                "__FILE__" => Some(token.at.string),
                _ => None,
            };
            if let Some(number) = number {
                let made = self.made(number, token.at);
                out.push(made);
                continue;
            }
            let Some(found) = self.macros.get(self.str(token)) else {
                out.push(token);
                continue;
            };
            if hides(hidden, self.str(token)) {
                out.push(Raw { painted: true, ..token });
                continue;
            }
            let name: Box<str> = self.str(token).into();
            let inner = Hidden { name: &name, outer: hidden };
            let body: Vec<Raw> = found.body.iter().map(|&raw| Raw { at: token.at, ..raw }).collect();
            let Some(params) = found.params.clone() else {
                let parts = body.iter().map(|&part| vec![part]).collect();
                let body = self.pasted(&body, parts);
                let made = self.expand(body, Some(&inner), false);
                prepend(&mut queue, made);
                continue;
            };
            // A function-like macro's name without arguments is just a name.
            while lines && queue.is_empty() {
                let Some(next) = self.more() else { break };
                queue.extend(next);
            }
            if !self.is(queue.front(), "(") {
                out.push(token);
                continue;
            }
            queue.pop_front();
            let Some(args) = self.arguments(&mut queue, lines) else {
                self.error(token.at, format!("'{name}' : unterminated macro invocation"));
                continue;
            };
            // One parameter given nothing is given nothing, not too few.
            let args = if args.is_empty() && params.len() == 1 { vec![Vec::new()] } else { args };
            if args.len() != params.len() {
                self.error(
                    token.at,
                    format!(
                        "'{name}' : macro expects {} arguments, given {}",
                        params.len(),
                        args.len()
                    ),
                );
                continue;
            }
            let whole = args.clone();
            let args: Vec<Vec<Raw>> =
                args.into_iter().map(|arg| self.expand(arg, hidden, false)).collect();
            let mut parts = Vec::with_capacity(body.len());
            for (at, &part) in body.iter().enumerate() {
                let index = (part.kind == RawKind::Ident)
                    .then(|| params.iter().position(|&p| self.str(p) == self.str(part)))
                    .flatten();
                // What is pasted is not expanded first.
                let pasted = self.is(body.get(at + 1), "##")
                    || at > 0 && self.is(body.get(at - 1), "##");
                parts.push(match index {
                    Some(k) if pasted => whole[k].clone(),
                    Some(k) => args[k].clone(),
                    None => vec![part],
                });
            }
            let substituted = self.pasted(&body, parts);
            let made = self.expand(substituted, Some(&inner), false);
            prepend(&mut queue, made);
        }
        out
    }

    /// A macro's body made one list, the tokens on both sides of each `##` one; `parts` is what
    /// each of its tokens came to.
    fn pasted(&mut self, body: &[Raw], parts: Vec<Vec<Raw>>) -> Vec<Raw> {
        let mut made: Vec<Raw> = Vec::new();
        // Whether there is something before the `##` to paste to.
        let (mut glue, mut something) = (false, false);
        for (&part, tokens) in body.iter().zip(parts) {
            if self.is(Some(&part), "##") && self.out.profile != Some(Profile::Es) {
                glue = true;
                continue;
            }
            let mut tokens = tokens.into_iter();
            if let (true, true, Some(left)) = (glue, something, made.last().copied()) {
                if let Some(right) = tokens.next() {
                    made.pop();
                    made.extend(self.paste(left, right));
                }
            } else {
                something = false;
            }
            let before = made.len();
            made.extend(tokens);
            something |= made.len() > before;
            glue = false;
        }
        made
    }

    /// Two tokens as one, or as they are where that is none.
    fn paste(&mut self, left: Raw, right: Raw) -> Vec<Raw> {
        let start = self.text.len();
        let text: String = [self.str(left), self.str(right)].concat();
        let first = text.as_bytes()[0];
        let word = text.bytes().all(|b| ident_part(b) || (b == b'.' && !ident_start(first)));
        let kind = if word && ident_start(first) {
            RawKind::Ident
        } else if word {
            RawKind::Number
        } else if PUNCTUATORS.contains(&&*text) {
            RawKind::Punct
        } else {
            return vec![left, right];
        };
        self.text.push_str(&text);
        vec![Raw { kind, painted: false, start, len: text.len(), at: left.at }]
    }

    /// A call's arguments after its parenthesis; None where it has no end.
    fn arguments(&mut self, queue: &mut VecDeque<Raw>, lines: bool) -> Option<Vec<Vec<Raw>>> {
        let mut args = vec![Vec::new()];
        let mut depth = 0;
        loop {
            let Some(part) = queue.pop_front() else {
                let next = if lines { self.more() } else { None };
                queue.extend(next?);
                continue;
            };
            match self.str(part) {
                "(" => depth += 1,
                ")" if depth == 0 => break,
                ")" => depth -= 1,
                "," if depth == 0 => {
                    args.push(Vec::new());
                    continue;
                }
                _ => (),
            }
            args.last_mut()?.push(part);
        }
        if args.len() == 1 && args[0].is_empty() {
            args.clear();
        }
        Some(args)
    }

    fn active(&self) -> bool {
        self.conditions.iter().all(|one| one.active)
    }

    fn lines(&mut self, versions: &[u32]) {
        let mut output = Vec::new();
        while let Some(tokens) = self.line() {
            if tokens.is_empty() {
                continue;
            }
            if self.is(tokens.first(), "##") && self.active() {
                self.error(tokens[0].at, "'#' : invalid directive".into());
                continue;
            }
            if !self.is(tokens.first(), "#") {
                if self.active() {
                    self.anything_seen = true;
                    output.extend(self.expand(tokens, None, true));
                }
                continue;
            }
            if tokens.len() > 1 {
                self.directive(&tokens, versions);
            }
        }
        for left in core::mem::take(&mut self.conditions) {
            self.error(left.at, "unterminated conditional directive".into());
        }
        for token in output {
            let text = self.str(token);
            let kind = match token.kind {
                RawKind::Ident => Kind::Ident,
                RawKind::Number if is_integer(text) => Kind::Int,
                RawKind::Number if float(text).is_some() => Kind::Float,
                RawKind::Punct if !text.starts_with('#') => Kind::Punct,
                _ => {
                    let message = match token.kind {
                        RawKind::Number => format!("'{text}' : invalid number"),
                        RawKind::Other => format!("'{text}' : invalid character"),
                        _ => "'#' : unexpected outside a directive".into(),
                    };
                    // A `##` is two of them.
                    let times = if text == "##" { 2 } else { 1 };
                    (0..times).for_each(|_| self.error(token.at, message.clone()));
                    continue;
                }
            };
            self.out.tokens.push(Token { kind, start: token.start, len: token.len, at: token.at });
        }
        let at = self.out.tokens.last().map_or(Pos { string: 0, line: 1 }, |last| last.at);
        self.out.tokens.push(Token { kind: Kind::End, start: 0, len: 0, at });
    }

    /// The conditionals are followed where the text is skipped too, to know where that ends.
    fn directive(&mut self, tokens: &[Raw], versions: &[u32]) {
        let hash = tokens[0].at;
        let rest = &tokens[2..];
        let name: Box<str> = self.str(tokens[1]).into();
        match &*name {
            "if" | "ifdef" | "ifndef" => {
                let value = if !self.active() {
                    None
                } else if &*name == "if" {
                    Some(self.condition(rest, hash))
                } else if let Some(&one) = rest.first().filter(|one| one.kind == RawKind::Ident) {
                    Some(self.macros.contains_key(self.str(one)) == (&*name == "ifdef"))
                } else {
                    self.error(hash, format!("#{name} needs a macro name"));
                    Some(false)
                };
                self.conditions.push(Condition {
                    active: value == Some(true),
                    taken: value != Some(false),
                    saw_else: false,
                    at: hash,
                });
                return;
            }
            "elif" | "else" => {
                // One that has its `#else` stays open.
                let open = self.conditions.last().is_some_and(|top| !top.saw_else);
                let Some(top) = open.then(|| self.conditions.pop()).flatten() else {
                    return self.error(hash, format!("#{name} without a matching #if"));
                };
                let free = self.active() && !top.taken;
                let last = &*name == "else";
                let value = free && (last || self.condition(rest, hash));
                self.conditions.push(Condition {
                    active: value,
                    taken: top.taken || value || last,
                    saw_else: last,
                    at: top.at,
                });
                return;
            }
            "endif" => {
                if self.conditions.pop().is_none() {
                    self.error(hash, "#endif without a matching #if".into());
                }
                return;
            }
            _ => (),
        }
        if !self.active() {
            return;
        }
        match &*name {
            "version" => self.version(rest, hash, versions),
            "define" => self.define(rest, hash),
            "undef" => {
                self.anything_seen = true;
                let Some(&one) = rest.first().filter(|one| one.kind == RawKind::Ident) else {
                    return self.error(hash, "#undef needs a macro name".into());
                };
                let text = self.str(one);
                if text.starts_with("GL_") || self.predefined(text) {
                    let message = format!("'{text}' : a predefined macro cannot be undefined");
                    return self.error(one.at, message);
                }
                let text: Box<str> = text.into();
                self.macros.remove(&text);
            }
            "error" => {
                let words: Vec<&str> = rest.iter().map(|&token| self.str(token)).collect();
                let message = format!("#error {}", words.join(" "));
                self.error(hash, message);
            }
            "pragma" => (),
            "extension" => self.extension(rest, hash),
            "line" => self.renumber(rest, hash),
            _ => self.error(tokens[1].at, format!("'{name}' : invalid directive")),
        }
    }

    fn predefined(&self, name: &str) -> bool {
        self.macros.get(name).is_some_and(|one| one.predefined)
    }

    fn plain(&self, token: Option<&Raw>) -> bool {
        token.is_some_and(|&t| t.kind == RawKind::Number && integer(self.str(t)).is_some())
    }

    fn version(&mut self, rest: &[Raw], hash: Pos, versions: &[u32]) {
        if self.version_seen || self.anything_seen {
            return self.error(
                hash,
                "#version must occur before anything else in the shader".into(),
            );
        }
        self.version_seen = true;
        self.anything_seen = true;
        if !self.plain(rest.first()) {
            return self.error(hash, "#version needs a number".into());
        }
        let asked = decimal(self.str(rest[0]));
        if self.version_of_es(rest, asked, hash) { return; }
        let Some(&version) = versions.iter().find(|&&one| one as i64 == asked) else {
            let known: Vec<String> =
                versions.iter().map(|v| format!("{}.{:02}", v / 100, v % 100)).collect();
            return self.error(
                rest[0].at,
                format!(
                    "version {asked} is not supported: this implementation compiles GLSL {}",
                    known.join(", ")
                ),
            );
        };
        (self.out.version, self.out.named) = (version, version);
        let mut profile = Profile::Core;
        if let Some(&named) = rest.get(1) {
            let text = self.str(named);
            let wrong = if named.kind != RawKind::Ident || rest.len() > 2 {
                "syntax error in #version"
            } else if version < 150 {
                "a profile needs version 150 or later"
            } else if text == "compatibility" {
                profile = Profile::Compatibility;
                ""
            } else if text == "core" {
                ""
            } else {
                "profile is not supported"
            };
            if !wrong.is_empty() {
                let message = format!("'{text}' : {wrong}");
                return self.error(named.at, message);
            }
        }
        if version >= 150 {
            self.out.profile = Some(profile);
            // Both profiles are this implementation's.
            for name in ["GL_core_profile", "GL_compatibility_profile"] {
                let body = vec![self.made(1, hash)];
                self.macros.insert(name.into(), Macro { params: None, predefined: true, body });
            }
        }
    }

    /// A version of OpenGL ES, which 4.1, 4.3 and 4.5 take beside their own: read as the desktop's
    /// that has all of it.
    fn version_of_es(&mut self, rest: &[Raw], asked: i64, hash: Pos) -> bool {
        let named = rest.get(1).is_some_and(|&one| self.str(one) == "es");
        let version = match asked {
            100 if rest.len() == 1 => 120,
            300 if named => 420,
            310 | 320 if named => 450,
            _ => return false,
        };
        (self.out.version, self.out.named) = (version, asked as u32);
        self.out.profile = Some(Profile::Es);
        self.name_extensions(true);
        for name in ["GL_ES", "GL_FRAGMENT_PRECISION_HIGH"] {
            let body = vec![self.made(1, hash)];
            self.macros.insert(name.into(), Macro { params: None, predefined: true, body });
        }
        true
    }

    /// A macro for each extension there is; OpenGL ES has others.
    fn name_extensions(&mut self, es: bool) {
        let at = Pos { string: 0, line: 1 };
        for &name in self.supported {
            if versions::named(name, es) {
                let body = vec![self.made(1, at)];
                self.macros.insert(name.into(), Macro { params: None, predefined: true, body });
            } else {
                self.macros.remove(name);
            }
        }
    }

    fn define(&mut self, rest: &[Raw], hash: Pos) {
        self.anything_seen = true;
        let Some(&named) = rest.first().filter(|one| one.kind == RawKind::Ident) else {
            return self.error(hash, "#define needs a macro name".into());
        };
        let name: Box<str> = self.str(named).into();
        if name.starts_with("GL_") || &*name == "defined" || self.predefined(&name) {
            return self.error(named.at, format!("'{name}' : a reserved name cannot be defined"));
        }
        if name.contains("__") {
            self.warning(
                named.at,
                format!("'{name}' : names containing two underscores are reserved"),
            );
        }
        // A parameter list only when the parenthesis touches the name.
        let touching = rest.get(1).is_some_and(|one| one.start == named.start + named.len);
        let (params, body) = if touching && self.is(rest.get(1), "(") {
            let Some((params, used)) = self.parameters(&rest[2..]) else {
                return self
                    .error(named.at, format!("'{name}' : malformed macro parameter list"));
            };
            (Some(params), &rest[2 + used..])
        } else {
            (None, &rest[1..])
        };
        if let Some(old) = self.macros.get(&name) {
            let same = |a: &[Raw], b: &[Raw]| {
                a.len() == b.len() && a.iter().zip(b).all(|(&a, &b)| self.str(a) == self.str(b))
            };
            let params_same = match (&old.params, &params) {
                (None, None) => true,
                (Some(a), Some(b)) => same(a, b),
                _ => false,
            };
            if !params_same || !same(&old.body, body) {
                return self.error(named.at, format!("'{name}' : macro redefined differently"));
            }
        }
        self.macros.insert(name, Macro { params, body: body.to_vec(), predefined: false });
    }

    /// A macro's parameters after the parenthesis, and how many tokens they took.
    fn parameters(&self, rest: &[Raw]) -> Option<(Vec<Raw>, usize)> {
        let mut params = Vec::new();
        if self.is(rest.first(), ")") {
            return Some((params, 1));
        }
        let mut at = 0;
        loop {
            params.push(*rest.get(at).filter(|one| one.kind == RawKind::Ident)?);
            at += 2;
            if self.is(rest.get(at - 1), ")") {
                return Some((params, at));
            }
            if !self.is(rest.get(at - 1), ",") {
                return None;
            }
        }
    }

    fn extension(&mut self, rest: &[Raw], hash: Pos) {
        self.anything_seen = true;
        let behaviour = rest.get(2).map_or("", |&one| self.str(one));
        if !self.is(rest.get(1), ":")
            || !matches!(behaviour, "require" | "enable" | "warn" | "disable")
        {
            return self
                .error(hash, "#extension needs a name, a colon and a behaviour".into());
        }
        let name = self.str(rest[0]);
        if name == "all" {
            if matches!(behaviour, "require" | "enable") {
                let message = format!("'{behaviour}' : not allowed with 'all'");
                self.error(rest[2].at, message);
            }
        } else if let Some(&known) = self.supported.iter().find(|one| **one == name) {
            let on = behaviour != "disable";
            match self.out.extensions.iter_mut().find(|one| one.0 == known) {
                Some(one) => one.1 = on,
                None => self.out.extensions.push((known, on)),
            }
        } else if behaviour != "disable" {
            let message = format!("'{name}' : extension is not supported");
            if behaviour == "require" {
                self.error(rest[0].at, message);
            } else {
                self.warning(rest[0].at, message);
            }
        }
    }

    fn renumber(&mut self, rest: &[Raw], hash: Pos) {
        let expanded = self.expand(rest.to_vec(), None, false);
        if !self.plain(expanded.first()) {
            return self.error(hash, "#line needs a line number".into());
        }
        // The line after the directive is the one numbered.
        self.line_shift += decimal(self.str(expanded[0])) - (hash.line + 1);
        if expanded.len() > 1 {
            if !self.plain(expanded.get(1)) {
                return self.error(hash, "#line needs a source string number".into());
            }
            self.string = Some(decimal(self.str(expanded[1])));
        }
    }

    fn condition(&mut self, rest: &[Raw], hash: Pos) -> bool {
        let mut resolved = Vec::new();
        let mut k = 0;
        while k < rest.len() {
            let token = rest[k];
            if token.kind != RawKind::Ident || self.str(token) != "defined" {
                resolved.push(token);
                k += 1;
                continue;
            }
            let parens = self.is(rest.get(k + 1), "(");
            let named = rest.get(k + 1 + parens as usize).filter(|one| one.kind == RawKind::Ident);
            let Some(&named) = named.filter(|_| !parens || self.is(rest.get(k + 3), ")")) else {
                self.error(token.at, "'defined' : needs a macro name".into());
                return false;
            };
            let known = self.macros.contains_key(self.str(named));
            resolved.push(self.made(known as i64, token.at));
            k += if parens { 4 } else { 2 };
        }
        let reported = self.out.diagnostics.len();
        let tokens = self.expand(resolved, None, false);
        let mut e = Expression { p: self, tokens: &tokens, at: 0, hash, failed: false,
            depth: 0, idle: false };
        let value = e.conditional();
        let failed = e.failed || e.at != tokens.len();
        if failed && self.out.diagnostics.len() == reported {
            self.error(hash, "malformed preprocessor expression".into());
        }
        !failed && value != 0
    }
}

fn prepend(queue: &mut VecDeque<Raw>, tokens: Vec<Raw>) {
    for token in tokens.into_iter().rev() {
        queue.push_front(token);
    }
}

/// An `#if` expression; both sides of each operator are read, whatever the first says.
struct Expression<'a, 'b> {
    p: &'a mut Preprocessor<'b>,
    tokens: &'a [Raw],
    at: usize,
    hash: Pos,
    failed: bool,
    depth: u32,
    /// Inside what the operand before decided: it is read, and nothing in it is wrong.
    idle: bool,
}

/// How tightly a binary operator binds, 0 for what is none.
pub fn precedence(op: &str) -> u8 {
    match op {
        "||" => 1,
        "^^" => 2,
        "&&" => 3,
        "|" => 4,
        "^" => 5,
        "&" => 6,
        "==" | "!=" => 7,
        "<" | ">" | "<=" | ">=" => 8,
        "<<" | ">>" => 9,
        "+" | "-" => 10,
        "*" | "/" | "%" => 11,
        _ => 0,
    }
}

impl Expression<'_, '_> {
    fn peek(&self) -> &str {
        self.tokens.get(self.at).map_or("", |&token| self.p.str(token))
    }

    fn expect(&mut self, text: &str) {
        self.failed |= self.peek() != text;
        self.at += 1;
    }

    fn conditional(&mut self) -> i32 {
        self.depth += 1;
        if self.depth > super::DEPTH {
            self.failed = true;
            self.at = self.tokens.len();
            return 0;
        }
        let value = self.selected();
        self.depth -= 1;
        value
    }

    fn selected(&mut self) -> i32 {
        let test = self.binary(1);
        if self.peek() != "?" {
            return test;
        }
        self.at += 1;
        let then = self.conditional();
        self.expect(":");
        let otherwise = self.conditional();
        if test != 0 { then } else { otherwise }
    }

    fn binary(&mut self, minimum: u8) -> i32 {
        let mut a = self.unary();
        loop {
            // The preprocessor has no `^^`.
            let level = precedence(self.peek());
            if level < minimum || level == 2 || level == 0 {
                return a;
            }
            let op: Box<str> = self.peek().into();
            self.at += 1;
            let idle = self.idle;
            self.idle |= match &*op {
                "&&" => a == 0,
                "||" => a != 0,
                _ => false,
            };
            let b = self.binary(level + 1);
            self.idle = idle;
            if matches!(&*op, "/" | "%") && b == 0 && self.idle {
                continue;
            }
            if matches!(&*op, "/" | "%") && b == 0 {
                let message = "division by zero in a preprocessor expression";
                self.p.error(self.hash, message.into());
                self.failed = true;
                a = 0;
                continue;
            }
            a = match &*op {
                "*" => a.wrapping_mul(b),
                "/" => a.wrapping_div(b),
                "%" => a.wrapping_rem(b),
                "+" => a.wrapping_add(b),
                "-" => a.wrapping_sub(b),
                "<<" => a.wrapping_shl(b as u32),
                ">>" => a.wrapping_shr(b as u32),
                "<" => (a < b) as i32,
                ">" => (a > b) as i32,
                "<=" => (a <= b) as i32,
                ">=" => (a >= b) as i32,
                "==" => (a == b) as i32,
                "!=" => (a != b) as i32,
                "&" => a & b,
                "^" => a ^ b,
                "|" => a | b,
                "&&" => (a != 0 && b != 0) as i32,
                _ => (a != 0 || b != 0) as i32,
            };
        }
    }

    fn unary(&mut self) -> i32 {
        let op = self.peek().as_bytes().first().copied().filter(|_| self.peek().len() == 1);
        match op {
            Some(op @ (b'+' | b'-' | b'!' | b'~')) => {
                self.at += 1;
                self.depth += 1;
                if self.depth > super::DEPTH {
                    self.failed = true;
                    self.at = self.tokens.len();
                    return 0;
                }
                let value = self.unary();
                self.depth -= 1;
                match op {
                    b'+' => value,
                    b'-' => value.wrapping_neg(),
                    b'!' => (value == 0) as i32,
                    _ => !value,
                }
            }
            _ => self.primary(),
        }
    }

    fn primary(&mut self) -> i32 {
        let Some(&token) = self.tokens.get(self.at) else {
            self.failed = true;
            self.at += 1;
            return 0;
        };
        self.at += 1;
        let text = self.p.str(token);
        if text == "(" {
            let value = self.conditional();
            self.expect(")");
            return value;
        }
        if token.kind == RawKind::Number && is_integer(text) {
            return to_int(integer(text.trim_end_matches(['u', 'U'])).unwrap_or(0.));
        }
        if token.kind == RawKind::Ident {
            if self.idle || self.p.out.profile != Some(Profile::Es) {
                return 0;
            }
            let message =
                format!("'{text}' : undefined identifier in a preprocessor expression");
            self.p.error(token.at, message);
        }
        self.failed = true;
        0
    }
}
