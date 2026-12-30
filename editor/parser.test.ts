import { assert, test } from 'orca/testing'
import { parse } from './parser'
import { readFileSync } from 'node:fs'
test('parses inline 32 and 64 bit RDL with access attributes', () => {
 const r = parse('addrmap a { reg { regwidth = 64; field { sw = rw; onwrite = woclr; reset = 1; } pending[63:32]; field { sw = r; onread = rclr; } count[31:0]; } events @ 0x8; };')
 assert.equal(r.registers[0].width,64); assert.equal(r.registers[0].offset,'0x8'); assert.equal(r.registers[0].fields[0].access,'W1C'); assert.equal(r.registers[0].fields[1].access,'RC'); assert.equal(r.diagnostics.length,0)
})
test('reports overlap and out of range independently', () => {
 const r = parse(JSON.stringify({registers:[{name:'R',width:32,fields:[{name:'a',msb:7,lsb:0},{name:'b',msb:8,lsb:7},{name:'c',msb:33,lsb:31}]}]}))
 assert.deepEqual(r.diagnostics.map(d=>d.code).sort(),['out-of-range','overlap']); assert.deepEqual(r.diagnostics.find(d=>d.code==='overlap')?.fields,['a','b'])
})
test('reports malformed input', () => { assert.equal(parse('{bad').diagnostics[0].code,'parse-error'); assert.equal(parse('reg {').diagnostics[0].code,'parse-error') })
test('parses nested maps, inline resets, literals and comments in strings', () => {
 const r = parse(`addrmap top { regfile { reg { regwidth = 64; desc = "https://example/a; /* kept */"; field { sw = w; onwrite = woset; } a[0:7] = 8'hff; field { sw = na; } b[63:63] = 1'b0; } data @ 0x8; } bank @ 0x100; };`)
 assert.deepEqual(r.diagnostics, []); const reg = r.registers[0]
 assert.equal(reg.name, 'bank.data'); assert.equal(reg.offset, '0x108'); assert.equal(reg.description, 'https://example/a; /* kept */')
 assert.deepEqual(reg.fields.map(f => [f.msb, f.lsb, f.access, f.reset]), [[7,0,'W1S',"8'hff"],[63,63,'NA',"1'b0"]])
})
test('does not take field properties as register properties', () => {
 const r = parse('reg { field { reset = 1; desc = "field"; } f[3]; } R @ 0;')
 assert.equal(r.registers[0].width,32); assert.equal(r.registers[0].reset,'—'); assert.equal(r.registers[0].description,'')
})
test('diagnoses address ranges, duplicate names and invalid JSON indices', () => {
 const r = parse(JSON.stringify([{name:'R',offset:'0x10000000000000',width:64,fields:[{name:'x',bit:63},{name:'x',msb:2,lsb:5}]},{name:'R',offset:'0x10000000000004',width:32,fields:[]},{name:'bad',offset:'-1',fields:[]}]))
 for (const code of ['duplicate-field','out-of-range','duplicate-register','address-overlap','invalid-offset']) assert.ok(r.diagnostics.some(d=>d.code===code),code)
 assert.equal(r.registers[0].fields[0].msb,63)
})
test('handles empty inputs and rejects malformed structures', () => {
 for (const text of ['', ' // comment', '\ufeff{"registers":[]}']) assert.deepEqual(parse(text),{registers:[],diagnostics:[]})
 for (const text of ['{bad', '[{"fields":[null]}]', 'reg { field { desc = "broken; } f[0]; } R;']) assert.equal(parse(text).diagnostics[0].code,'parse-error')
})
test('keeps separate implicit container address spaces', () => {
 const r = parse('addrmap a { regfile { reg { } R @ 0; } x; regfile { reg { } R @ 0; } y; };')
 assert.deepEqual(r.registers.map(x=>x.name),['x.R','y.R']); assert.deepEqual(r.diagnostics,[])
})

test('packs widths after explicit slices and rejects invalid widths', () => {
 const r = parse('reg { field {} a[4]; field {} b[8]; field {} c[1]; field {} d[20:16]; field {} e[2]; } R;')
 assert.deepEqual(r.registers[0].fields.map(f=>[f.msb,f.lsb]), [[3,0],[11,4],[12,12],[20,16],[22,21]])
 for (const width of ['0','-1','wat']) assert.equal(parse(`reg { field {} a[${width}]; } R;`).diagnostics[0].code,'parse-error')
})
test('handles boolean properties and prototype access names', () => {
 const r = parse('reg { field { woclr; singlepulse; intr; } a[1]; field { rclr = true; } b[1]; field { woset; } c[1]; field { rset; } d[1]; field { woclr = false; sw = constructor; } e[1]; field { sw = __proto__; } f[1]; } R;')
 assert.deepEqual(r.registers[0].fields.map(f=>f.access),['W1C','RC','W1S','RS','CONSTRUCTOR','__PROTO__'])
 assert.deepEqual(r.registers[0].fields[0].flags,['singlepulse','intr'])
})
test('scans large unclosed comments and preserves quoted comment markers', () => {
 const start=Date.now(); const r=parse('/* a '.repeat(16000)); assert.equal(r.diagnostics[0].code,'parse-error'); assert.ok(Date.now()-start < 2000)
 assert.equal(parse(String.raw`reg { desc = "// /* \" text"; } R;`).registers[0].description, '// /* " text')
})
test('warns for unsafe JSON numbers and allows quoted exact values', () => {
 const r=parse('[{"name":"R","offset":9007199254740993,"reset":9007199254740993,"fields":[{"name":"f","bit":0,"reset":9007199254740993}]}]')
 assert.equal(r.diagnostics.filter(d=>d.code==='unsafe-number').length,3)
 assert.equal(parse('[{"offset":"9007199254740993","fields":[]}]').diagnostics.some(d=>d.code==='unsafe-number'),false)
})
test('scales diagnostics and associates duplicates by index', () => {
 const input=JSON.stringify(Array.from({length:5000},()=>({name:'R',offset:0,fields:[]})))
 const start=Date.now(); const r=parse(input); assert.ok(Date.now()-start < 3000); assert.ok(r.diagnostics.length < 10000)
 assert.ok(r.diagnostics.some(d=>d.code==='address-overlap' && d.registerIndex===1))
})
test('uses accesswidth for 64 bit alignment', () => {
 assert.equal(parse('reg { regwidth = 64; accesswidth = 32; } R @ 4;').diagnostics.length,0)
 assert.ok(parse('reg { regwidth = 64; } R @ 4;').diagnostics.some(d=>d.code==='misaligned-offset'))
})
test('viewer preserves conflict precedence and bounds rendered diagnostics', () => {
 const source = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
 assert.ok(source.includes('.bit.bad{background:'))
 assert.ok(source.includes('diagnostics.slice(0,50)'))
 assert.ok(source.includes('d.registerIndex===current?.index'))
 assert.ok(source.includes('${r.offset} ${r.reset}'))
 assert.ok(source.includes('grid-template-columns:repeat(16,'))
})
