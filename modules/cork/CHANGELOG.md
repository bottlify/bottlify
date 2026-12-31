# Changelog

What changes for someone who uses `@bottlify/cork`.

## Unreleased

- **Changed:** `createMachine()` answers a promise: `const machine = await createMachine(...)`. The
  machine's memory is shared and lies in a run's (`run`, or one opened for the machine), so a page
  has to be cross-origin isolated. The program's RAM begins at `machine.layout.runBase`, and a
  read past its end faults, where it found the RAM's own bytes.
- **Removed:** `createMachine({ growing })` and the machine's `grow()`; `readUndoLog`,
  `resetUndoLog` and `spansOf`.
- **Changed:** the interpreter is in Rust, a third faster on average than the one in C before it.
- **Changed:** an engine without WebAssembly SIMD is refused as the machine is made.
- **Fixed:** `createMachine()` threw at its first translation unless the caller had placed the
  translator's workspace, and a machine disposed of kept its memory.
