# CSR RDL Viewer

An offline Orca custom editor for browsing register maps in `.rdl` and `.csr.json` files. It displays offsets, widths, resets, descriptions, access badges, a searchable register table, and bit layouts up to 64 bits. Overlapping and out-of-range fields are highlighted in both diagnostic banners and the layout. Changes made in the Source view refresh the viewer; the viewer does not modify files.

## Formats

SystemRDL support is a subset: inline `addrmap`, `regfile`, `reg` and `field` declarations, including auto-packed single-bracket widths and explicit reversed field ranges, inline field resets, numeric literals, and `regwidth`, `desc`, `sw`, `reset`, `onwrite` and `onread` properties. A field declared `data[8]` occupies eight bits starting at the next free offset; `[msb:lsb]` specifies an explicit range, and `[1]` declares one bit. Boolean `woclr`, `woset`, `rclr`, `rset`, `singlepulse`, and `intr` accept shorthand or true/false assignments. Implicit offsets display as `auto`; explicit offsets in nested containers are combined when their bases are known. Address overlap and alignment diagnostics only compare explicit offsets in the same known address space. Named component instances, arrays, preprocessing, expressions and full SystemRDL elaboration are not supported.

CSR JSON accepts a top-level array or an object with a `registers` array. Registers have `name`, `offset`, `width`, `reset`, `description` and a `fields` array; fields have `name`, `msb`, `lsb`, `access`, `reset` and `description`. See `fixtures/` for 32-bit, 64-bit and invalid examples. Quote large numeric values to preserve their exact representation.

## Verification

Run `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. The editor requires Orca 1.4.248 or newer and an isolated desktop frame.
