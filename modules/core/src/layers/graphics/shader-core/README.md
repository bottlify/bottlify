# A shader's body, whatever language it came in

`ir.rs` holds a body as tables of words: nodes for expressions, statements in order. `wgsl.rs` writes
one as WGSL. Neither knows the bytecode or the language a body was read from; Metal's would be another
printer beside `wgsl.rs`. Shared by Direct3D 10 and 11 (`../d3d10-core`) and meant for GLSL.

No crate: a core mounts both at its root, needs `alloc`, and allocates as it likes.

```rust
#[path = "../shader-core/ir.rs"]
mod ir;
#[path = "../shader-core/wgsl.rs"]
mod wgsl;
```

```rust
let ir = Ir::default();
let sum = ir.group(Binary::Add, ir.var(Var::Temp, 0), ir.make(F4, &[ir.float(1.0)]));
ir.emit(Statement::Let(ir.var(Var::Held, 0), sum));   // let held0 = (r0 + vec4<f32>(1.0));
wgsl::body(&ir, "icb", "    return;", &mut text);
```

- A node names nodes made before it, and several may read one: it is written out at each.
- `Whole` is a pair of brackets. The printer adds none, so a front end groups what it nests.
- `Return` is written by who links the body: the third argument of `wgsl::body`.
- A name is a kind and a number (`Var`); a new kind is a line there and one in `wgsl.rs`, and so is a
  function (`Func`).

Not here yet, and asked for by GLSL: functions with `in`, `out` and `inout`, structures and arrays as
values, matrices, a loop with a step that `continue` runs, a `switch` that falls through, and a choice
that makes one side only. `&&` and `||` are (`Both`, `Either`), and the slopes, samples and `discard`.

`passes.rs` and `tessellator.rs` are the compute passes of the stages a GPU has none of, the same for
either language: the sums and lists after a geometry shader, the capture of what it made, and the fixed-function tessellator with its
sums (`tessellator.wgsl`, `tessellatorSums.wgsl`). A core gives each its bind group and how its numbers
are declared, and runs them itself.
