import { assert, test } from 'orca/testing'
import { parse } from './parser'
import { readFileSync } from 'node:fs'

test('parses inline 32 and 64 bit RDL with access attributes', () => {
  const r = parse('addrmap a { reg { regwidth = 64; field { sw = rw; onwrite = woclr; reset = 1; } pending[63:32]; field { sw = r; onread = rclr; } count[31:0]; } events @ 0x8; };')
  assert.equal(r.registers[0].width, 64)
  assert.equal(r.registers[0].offset, '0x8')
  assert.equal(r.registers[0].fields[0].access, 'W1C')
  assert.equal(r.registers[0].fields[1].access, 'RC')
  assert.equal(r.diagnostics.length, 0)
})

test('reports overlap and out of range independently', () => {
  const r = parse(JSON.stringify({ registers: [{ name: 'R', width: 32, fields: [{ name: 'a', msb: 7, lsb: 0 }, { name: 'b', msb: 8, lsb: 7 }, { name: 'c', msb: 33, lsb: 31 }] }] }))
  assert.deepEqual(r.diagnostics.map(d => d.code).sort(), ['out-of-range', 'overlap'])
  assert.deepEqual(r.diagnostics.find(d => d.code === 'overlap')?.fields, ['a', 'b'])
})

test('reports malformed input', () => {
  assert.equal(parse('{bad').diagnostics[0].code, 'parse-error')
  assert.equal(parse('reg {').diagnostics[0].code, 'parse-error')
})

test('parses nested maps, inline resets, literals and comments in strings', () => {
  const r = parse(`addrmap top { regfile { reg { regwidth = 64; desc = "https://example/a; /* kept */"; field { sw = w; onwrite = woset; } a[0:7] = 8'hff; field { sw = na; } b[63:63] = 1'b0; } data @ 0x8; } bank @ 0x100; };`)
  assert.deepEqual(r.diagnostics, [])
  const reg = r.registers[0]
  assert.equal(reg.name, 'bank.data')
  assert.equal(reg.offset, '0x108')
  assert.equal(reg.description, 'https://example/a; /* kept */')
  assert.deepEqual(reg.fields.map(f => [f.msb, f.lsb, f.access, f.reset]), [[7, 0, 'W1S', "8'hff"], [63, 63, 'NA', "1'b0"]])
})

test('does not take field properties as register properties', () => {
  const r = parse('reg { field { reset = 1; desc = "field"; } f[3]; } R @ 0;')
  assert.equal(r.registers[0].width, 32)
  assert.equal(r.registers[0].reset, '—')
  assert.equal(r.registers[0].description, '')
})

test('diagnoses address ranges, duplicate names and invalid JSON indices', () => {
  const r = parse(JSON.stringify([{ name: 'R', offset: '0x10000000000000', width: 64, fields: [{ name: 'x', bit: 63 }, { name: 'x', msb: 2, lsb: 5 }] }, { name: 'R', offset: '0x10000000000004', width: 32, fields: [] }, { name: 'bad', offset: '-1', fields: [] }]))
  for (const code of ['duplicate-field', 'out-of-range', 'duplicate-register', 'address-overlap', 'invalid-offset']) {
    assert.ok(r.diagnostics.some(d => d.code === code), code)
  }
  assert.equal(r.registers[0].fields[0].msb, 63)
})

test('handles empty inputs and rejects malformed structures', () => {
  for (const text of ['', ' // comment', '\ufeff{"registers":[]}']) assert.deepEqual(parse(text), { registers: [], diagnostics: [] })
  for (const text of ['{bad', '[{"fields":[null]}]', 'reg { field { desc = "broken; } f[0]; } R;']) assert.equal(parse(text).diagnostics[0].code, 'parse-error')
})

test('keeps separate implicit container address spaces', () => {
  const r = parse('addrmap a { regfile { reg { } R @ 0; } x; regfile { reg { } R @ 0; } y; };')
  assert.deepEqual(r.registers.map(x => x.name), ['x.R', 'y.R'])
  assert.deepEqual(r.diagnostics, [])
})

test('packs widths after explicit slices and rejects invalid widths', () => {
  const r = parse('reg { field {} a[4]; field {} b[8]; field {} c[1]; field {} d[20:16]; field {} e[2]; } R;')
  assert.deepEqual(r.registers[0].fields.map(f => [f.msb, f.lsb]), [[3, 0], [11, 4], [12, 12], [20, 16], [22, 21]])
  for (const width of ['0', '-1', 'wat']) assert.equal(parse(`reg { field {} a[${width}]; } R;`).diagnostics[0].code, 'parse-error')
})

test('handles boolean properties and prototype access names', () => {
  const r = parse('reg { field { woclr; singlepulse; intr; } a[1]; field { rclr = true; } b[1]; field { woset; } c[1]; field { rset; } d[1]; field { woclr = false; sw = constructor; } e[1]; field { sw = __proto__; } f[1]; } R;')
  assert.deepEqual(r.registers[0].fields.map(f => f.access), ['W1C', 'RC', 'W1S', 'RS', 'CONSTRUCTOR', '__PROTO__'])
  assert.deepEqual(r.registers[0].fields[0].flags, ['singlepulse', 'intr'])
})

test('scans large unclosed comments and preserves quoted comment markers', () => {
  const start = Date.now()
  const r = parse('/* a '.repeat(16000))
  assert.equal(r.diagnostics[0].code, 'parse-error')
  assert.ok(Date.now() - start < 2000)
  assert.equal(parse(String.raw`reg { desc = "// /* \" text"; } R;`).registers[0].description, '// /* " text')
})

test('warns for unsafe JSON numbers and allows quoted exact values', () => {
  const r = parse('[{"name":"R","offset":9007199254740993,"reset":9007199254740993,"fields":[{"name":"f","bit":0,"reset":9007199254740993}]}]')
  assert.equal(r.diagnostics.filter(d => d.code === 'unsafe-number').length, 3)
  assert.equal(parse('[{"offset":"9007199254740993","fields":[]}]').diagnostics.some(d => d.code === 'unsafe-number'), false)
})

test('scales diagnostics and associates duplicates by index', () => {
  const input = JSON.stringify(Array.from({ length: 5000 }, () => ({ name: 'R', offset: 0, fields: [] })))
  const start = Date.now()
  const r = parse(input)
  assert.ok(Date.now() - start < 3000)
  assert.ok(r.diagnostics.length < 10000)
  assert.ok(r.diagnostics.some(d => d.code === 'address-overlap' && d.registerIndex === 1))
})

test('uses accesswidth for 64 bit alignment', () => {
  assert.equal(parse('reg { regwidth = 64; accesswidth = 32; } R @ 4;').diagnostics.length, 0)
  assert.ok(parse('reg { regwidth = 64; } R @ 4;').diagnostics.some(d => d.code === 'misaligned-offset'))
})

test('viewer preserves conflict precedence and bounds rendered diagnostics', () => {
  const source = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('.bit.bad{background:'))
  assert.ok(source.includes('diagnostics.slice(0,50)'))
  assert.ok(source.includes('d.registerIndex===current?.index'))
  assert.ok(source.includes('${r.offset} ${r.reset}'))
  assert.ok(source.includes('grid-template-columns:repeat(16,'))
})

// --- v0.2 tests: manifest, nested hierarchies, parameters/expressions, arrays, fixtures ---

test('orca-plugin.json registers both .rdl and .csr.json custom editor associations', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.manifestVersion, 2)
  assert.ok(!String(manifest.id).startsWith('orca-'))
  assert.equal('fileTypes' in manifest, false)
  assert.equal('editorFileTypes' in manifest, false)
  const editor = manifest.contributes?.customEditors?.[0]
  assert.ok(editor)
  assert.ok(editor.extensions.includes('.rdl'))
  assert.ok(editor.extensions.includes('.csr.json'))
  assert.ok(editor.filenames.includes('csr.json'))
  assert.equal(editor.priority, 'default')
  assert.equal('fileTypes' in editor, false)
})

test('elaborates deep nested addrmap and regfile hierarchies with inherited defaults', () => {
  const r = parse(`
    addrmap soc {
      default regwidth = 64;
      default accesswidth = 32;
      default sw = r;
      default reset = 0;
      addrmap cluster {
        regfile bank {
          reg {
            field {} lo[31:0];
            field { sw = rw; } hi[63:32];
          } status @ 0x4;
        } b0 @ 0x20;
      } c0 @ 0x100;
    };
  `)
  assert.deepEqual(r.diagnostics, [])
  assert.equal(r.registers.length, 1)
  const reg = r.registers[0]
  assert.equal(reg.name, 'c0.b0.status')
  assert.equal(reg.offset, '0x124')
  assert.equal(reg.width, 64)
  assert.equal(reg.accesswidth, 32)
  assert.deepEqual(reg.fields.map(f => [f.name, f.msb, f.lsb, f.access, f.reset]), [
    ['lo', 31, 0, 'RO', '0'],
    ['hi', 63, 32, 'RW', '0']
  ])
})

test('evaluates parameterized components, dependent defaults, expressions, and $clog2', () => {
  const r = parse(`
    field vec_f #(longint unsigned BITS = 8) {
      fieldwidth = BITS;
      sw = rw;
    };
    reg param_r #(
      longint unsigned WIDTH = 32,
      longint unsigned DEPTH = 16,
      longint unsigned RESET_V = (1 << 3) | 1,
      boolean IS_WIDE = WIDTH == 64,
      string TAG = "Default"
    ) {
      regwidth = WIDTH;
      desc = TAG;
      field { sw = rw; reset = RESET_V; } idx[$clog2(DEPTH) - 1 : 0];
      vec_f #(.BITS(IS_WIDE ? 16 : 8)) payload;
      field { sw = r; ispresent = IS_WIDE; } upper[63:48];
    };
    addrmap top #(longint unsigned BASE = 0x200, longint unsigned STEP = 0x10) {
      param_r #(.WIDTH(32), .DEPTH(8), .TAG("Narrow")) r_narrow @ BASE;
      param_r #(.WIDTH(64), .DEPTH(32), .RESET_V(0x1f), .TAG("Wide")) r_wide @ (BASE + STEP);
      param_r #(32, 4) r_pos @ (BASE + STEP * 2);
    };
  `)
  assert.deepEqual(r.diagnostics, [])
  assert.equal(r.registers.length, 3)

  const [narrow, wide, pos] = r.registers
  assert.equal(narrow.name, 'r_narrow')
  assert.equal(narrow.offset, '0x200')
  assert.equal(narrow.width, 32)
  assert.equal(narrow.description, 'Narrow')
  assert.deepEqual(narrow.fields.map(f => [f.name, f.msb, f.lsb, f.reset]), [
    ['idx', 2, 0, '9'],
    ['payload', 10, 3, '—']
  ])

  assert.equal(wide.name, 'r_wide')
  assert.equal(wide.offset, '0x210')
  assert.equal(wide.width, 64)
  assert.equal(wide.description, 'Wide')
  assert.deepEqual(wide.fields.map(f => [f.name, f.msb, f.lsb, f.reset]), [
    ['idx', 4, 0, '0x1f'],
    ['payload', 20, 5, '—'],
    ['upper', 63, 48, '—']
  ])

  assert.equal(pos.name, 'r_pos')
  assert.equal(pos.offset, '0x220')
  assert.deepEqual(pos.fields[0], { name: 'idx', msb: 1, lsb: 0, flags: [], access: 'RW', reset: '9', description: '' })
})

test('expands 1D and 2D register arrays with default, explicit, and aligned strides', () => {
  const r = parse(`
    addrmap arr_top #(longint unsigned N = 3) {
      reg {
        field { sw = rw; } data[31:0];
      } simple[N] @ 0x0;
      reg {
        regwidth = 64;
        field { sw = rw; } val[63:0];
      } strided[2] @ 0x20 += 0x10;
      reg {
        field { sw = rw; } cell[31:0];
      } grid[2][3] @ 0x100;
      reg {
        field { sw = rw; } a[31:0];
      } aligned[2] @ 0x200 %= 0x10;
    };
  `)
  assert.deepEqual(r.diagnostics, [])
  assert.deepEqual(
    r.registers.map(reg => [reg.name, reg.offset]),
    [
      ['simple[0]', '0x0'],
      ['simple[1]', '0x4'],
      ['simple[2]', '0x8'],
      ['strided[0]', '0x20'],
      ['strided[1]', '0x30'],
      ['grid[0][0]', '0x100'],
      ['grid[0][1]', '0x104'],
      ['grid[0][2]', '0x108'],
      ['grid[1][0]', '0x10c'],
      ['grid[1][1]', '0x110'],
      ['grid[1][2]', '0x114'],
      ['aligned[0]', '0x200'],
      ['aligned[1]', '0x210']
    ]
  )
})

test('expands regfile arrays with automatic span, alignment, and dynamic property overrides', () => {
  const r = parse(`
    regfile bank_rf {
      alignment = 0x10;
      reg { field { sw = rw; reset = 0; } en[0:0]; } ctrl @ 0x0;
      reg { field { sw = r; } busy[0:0]; } stat @ 0x4;
    };
    addrmap top {
      bank_rf auto_bank[2] @ 0x0;
      bank_rf explicit_bank[2] @ 0x100 += 0x40;
      auto_bank[1].ctrl->desc = "Bank 1 control";
      explicit_bank.ctrl.en->reset = 1;
      explicit_bank[0].ctrl.en->woclr;
    };
  `)
  assert.deepEqual(r.diagnostics, [])
  assert.deepEqual(
    r.registers.map(reg => [reg.name, reg.offset, reg.description]),
    [
      ['auto_bank[0].ctrl', '0x0', ''],
      ['auto_bank[0].stat', '0x4', ''],
      ['auto_bank[1].ctrl', '0x10', 'Bank 1 control'],
      ['auto_bank[1].stat', '0x14', ''],
      ['explicit_bank[0].ctrl', '0x100', ''],
      ['explicit_bank[0].stat', '0x104', ''],
      ['explicit_bank[1].ctrl', '0x140', ''],
      ['explicit_bank[1].stat', '0x144', '']
    ]
  )
  assert.equal(r.registers[4].fields[0].reset, '1')
  assert.equal(r.registers[4].fields[0].access, 'W1C')
  assert.equal(r.registers[6].fields[0].reset, '1')
  assert.equal(r.registers[6].fields[0].access, 'RW')
})

test('supports caller-scoped expressions in named instantiations and multiple instances per statement', () => {
  const r = parse(`
    field rw_f { sw = rw; };
    reg pair_r #(longint unsigned W = 32) {
      regwidth = W;
      rw_f lo[W / 2 - 1 : 0] = 0, hi[W - 1 : W / 2] = 1;
    };
    addrmap top #(longint unsigned COUNT = 2, longint unsigned OFF = 0x10) {
      pair_r #(.W(32)) a @ 0x0, b[COUNT] @ OFF += 0x8;
    };
  `)
  assert.deepEqual(r.diagnostics, [])
  assert.deepEqual(r.registers.map(x => [x.name, x.offset]), [
    ['a', '0x0'],
    ['b[0]', '0x10'],
    ['b[1]', '0x18']
  ])
  assert.deepEqual(r.registers[0].fields.map(f => [f.name, f.msb, f.lsb, f.reset]), [
    ['lo', 15, 0, '0'],
    ['hi', 31, 16, '1']
  ])
})

test('rejects invalid array bounds, division by zero, unknown params, and recursive types', () => {
  assert.equal(parse('addrmap a { reg { field {} f[0:0]; } r[0] @ 0; };').diagnostics[0].code, 'parse-error')
  assert.equal(parse('addrmap a { reg { field {} f[0:0]; } r[-1] @ 0; };').diagnostics[0].code, 'parse-error')
  assert.equal(parse('addrmap a { reg { field {} f[0:0]; } r[100000] @ 0; };').diagnostics[0].code, 'parse-error')
  assert.equal(parse('addrmap a { reg { field {} f[1/0:0]; } r @ 0; };').diagnostics[0].code, 'parse-error')
  assert.equal(parse('addrmap a { reg { field {} f[MISSING-1:0]; } r @ 0; };').diagnostics[0].code, 'parse-error')
  assert.equal(parse('regfile loop { loop sub @ 0x0; }; addrmap top { loop root @ 0x0; };').diagnostics[0].code, 'parse-error')
})

test('parses repository fixtures cleanly and flags invalid fixtures accurately', () => {
  const readFixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')

  const exampleRdl = parse(readFixture('example.rdl'))
  assert.deepEqual(exampleRdl.diagnostics, [])
  assert.equal(exampleRdl.registers.length, 2)

  const exampleJson = parse(readFixture('example.csr.json'))
  assert.deepEqual(exampleJson.diagnostics, [])
  assert.equal(exampleJson.registers.length, 2)

  const overlapJson = parse(readFixture('overlap.csr.json'))
  assert.deepEqual(overlapJson.diagnostics.map(d => d.code).sort(), ['out-of-range', 'overlap'])

  const complexSoc = parse(readFixture('complex_soc.rdl'))
  assert.deepEqual(complexSoc.diagnostics, [])
  assert.deepEqual(
    complexSoc.registers.map(r => [r.name, r.offset]),
    [
      ['dma.version', '0x1000'],
      ['dma.ch[0].ctrl', '0x1040'],
      ['dma.ch[0].desc_ring[0]', '0x1048'],
      ['dma.ch[0].desc_ring[1]', '0x104c'],
      ['dma.ch[1].ctrl', '0x1080'],
      ['dma.ch[1].desc_ring[0]', '0x1088'],
      ['dma.ch[1].desc_ring[1]', '0x108c'],
      ['accel.tile[0][0]', '0x1200'],
      ['accel.tile[0][1]', '0x1204'],
      ['accel.tile[1][0]', '0x1208'],
      ['accel.tile[1][1]', '0x120c']
    ]
  )
  const ch1Ctrl = complexSoc.registers.find(r => r.name === 'dma.ch[1].ctrl')!
  assert.equal(ch1Ctrl.description, 'High-priority DMA channel control')
  assert.deepEqual(ch1Ctrl.fields.map(f => [f.name, f.msb, f.lsb, f.access]), [
    ['enable', 0, 0, 'RW'],
    ['mode', 2, 1, 'RW'],
    ['burst_idx', 7, 4, 'RW'],
    ['fifo_level', 11, 8, 'RO'],
    ['err_intr', 31, 31, 'W1C']
  ])

  const brokenArrays = parse(readFixture('array_overlap.rdl'))
  const codes = new Set(brokenArrays.diagnostics.map(d => d.code))
  assert.ok(codes.has('out-of-range'))
  assert.ok(codes.has('misaligned-offset'))
  assert.ok(codes.has('address-overlap'))
})

test('packs implicit registers in container arrays and reports actual overlaps', () => {
  const source = (stride: string) => `addrmap top {
    regfile { reg {} a @ 0x0; reg {} b; } bank[2] @ 0x100 ${stride};
  };`
  const packed = parse(source(''))
  assert.deepEqual(packed.registers.map(r => [r.name, r.offset]), [
    ['bank[0].a', '0x100'], ['bank[0].b', '0x104'],
    ['bank[1].a', '0x108'], ['bank[1].b', '0x10c']
  ])
  assert.equal(packed.diagnostics.filter(d => d.code === 'address-overlap').length, 0)
  assert.ok(parse(source('+= 4')).diagnostics.some(d => d.code === 'address-overlap'))
})

test('short circuits ternary and logical expressions while validating syntax', () => {
  const r = parse(`addrmap top { reg {
    field { reset = 1 ? 1 : (1 / 0); } a[0:0];
    field { reset = 0 && (1 / 0); } b[1:1];
    field { reset = 1 || (1 / 0); } c[2:2];
    field { reset = 0 ? (1 / 0) : (1 ? 1 : 1 / 0); } d[3:3];
  } r @ 0; };`)
  assert.deepEqual(r.registers[0].fields.map(f => f.reset), ['1', '0', '1', '1'])
  assert.match(parse('addrmap top { reg { field { reset = 1 && (1 / 0); } a[0:0]; } r; };').diagnostics[0].message, /Division by zero/)
  assert.equal(parse('addrmap top { reg { field { reset = 1 ? 1 : (1 + ); } a[0:0]; } r; };').diagnostics[0].code, 'parse-error')
})

test('aligns implicit nested containers and rounds array element spans', () => {
  const r = parse(`addrmap top {
    regfile {
      reg {} first @ 0;
      regfile { reg { regwidth = 64; } wide; reg {} last; } nested;
      reg {} after;
    } bank[2] @ 0x100;
  };`)
  assert.deepEqual(r.registers.map(reg => [reg.name, reg.offset]), [
    ['bank[0].first', '0x100'], ['bank[0].nested.wide', '0x108'],
    ['bank[0].nested.last', '0x110'], ['bank[0].after', '0x118'],
    ['bank[1].first', '0x120'], ['bank[1].nested.wide', '0x128'],
    ['bank[1].nested.last', '0x130'], ['bank[1].after', '0x138']
  ])
  assert.deepEqual(r.diagnostics, [])
})
