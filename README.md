# CSR RDL Viewer

An offline Orca custom editor for browsing register maps in `.rdl`, `.csr.json`, and `csr.json` files. It displays offsets, widths, resets, descriptions, access badges, a searchable register table, and bit layouts up to 64 bits. Overlapping and out-of-range fields are highlighted in both diagnostic banners and the layout. Changes made in the Source view refresh the viewer; the viewer does not modify files.

## Formats

SystemRDL support covers a broad SystemRDL 2.0 subset:
- Inline and named reusable `addrmap`, `regfile`, `reg`, and `field` declarations (with scoped definitions, multi-level nested hierarchies, and multiple instances per declaration).
- Parameterized components (`#(...)` parameter lists with defaults and named/positional `#(.PARAM(expr))` overrides) and constant arithmetic expressions (`+`, `-`, `*`, `/`, `%`, `**`, `<<`, `>>`, bitwise/logical/comparison/ternary operators, and `$clog2(...)`) in widths, bit ranges, offsets, strides, alignments, array dimensions, resets, and `ispresent`.
- 1D and multi-dimensional arrays on `reg`, `regfile`, and `addrmap` instances (`[N]`, `[M][N]`) with automatic byte-span strides or explicit `+= stride` and `%= align` modifiers.
- Auto-packed single-bracket widths (`data[8]`), explicit normal/reversed ranges (`[msb:lsb]`, `[lsb:msb]`), `fieldwidth`, inline field resets, sized/unsized Verilog/RDL numeric literals, `enum` declarations, and dynamic property overrides (`path->prop = value;`).
- Inherited `default regwidth`, `default accesswidth`, `default sw`, `default reset`, `default onwrite`, `default onread`, and `default alignment` across nested containers, plus boolean shorthand or explicit assignments for `woclr`, `woset`, `rclr`, `rset`, `singlepulse`, and `intr`.
- Implicit offsets display as `auto`; explicit offsets in nested containers are combined when their bases are known. Address overlap and alignment diagnostics compare explicit offsets within the same known address space. Preprocessor directives (`\`include` / `\`define`) and full SystemRDL procedural/UDP elaboration are not supported.

CSR JSON accepts a top-level array or an object with a `registers` array. Registers have `name`, `offset`, `width`, `reset`, `description` and a `fields` array; fields have `name`, `msb`, `lsb`, `access`, `reset` and `description`. See `fixtures/` for 32-bit, 64-bit, complex parameterized/array SystemRDL, and invalid examples. Quote large numeric values to preserve their exact representation.

## File Registration

`orca-plugin.json` registers the custom editor via `contributes.customEditors[0]` with `extensions: [".rdl", ".csr.json"]`, `filenames: ["csr.json"]`, and `priority: "default"`. Per Orca's manifest schema, `fileTypes` and `editorFileTypes` are catalog-only fields in `orca-catalog.json` (not allowed in `orca-plugin.json`). When publishing a catalog release entry, include `"csr.json"` alongside `"rdl"` in `fileTypes` and `editorFileTypes` if listing compound suffixes in the catalog metadata.

## Verification

Run `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. The editor requires Orca 1.4.248 or newer and an isolated desktop frame.
