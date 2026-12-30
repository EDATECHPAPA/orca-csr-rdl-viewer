export type Field = { name: string; msb: number; lsb: number; access: string; reset: string; description: string; flags?: string[] }
export type Register = { name: string; offset: string; width: number; reset: string; description: string; fields: Field[]; addressSpace?: string; accesswidth?: number }
export type Diagnostic = { register: string; registerIndex?: number; fields: string[]; code: string; message: string }
export type Result = { registers: Register[]; diagnostics: Diagnostic[] }
const str = (x: unknown, fallback = '') => x == null ? fallback : String(x)
function literal(x: unknown): bigint | undefined {
  if (typeof x === 'number') return Number.isSafeInteger(x) ? BigInt(x) : undefined
  if (typeof x !== 'string') return undefined
  const m = x.trim().match(/^(-?)(?:(?:\d+)?'([hbod])|0([xbo]))?([\da-f][\da-f_]*)$/i)
  if (!m) return undefined
  const radix = (m[2] || m[3] || 'd').toLowerCase()
  try { const n = BigInt((radix === 'd' ? '' : radix === 'h' ? '0x' : '0' + radix) + m[4].replace(/_/g, '')); return m[1] ? -n : n } catch { return undefined }
}
function integer(x: unknown): number { const n = literal(x); return n !== undefined && n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : NaN }
function access(sw: unknown, onwrite?: unknown, onread?: unknown): string {
  const s = str(sw, 'rw').toLowerCase(), w = str(onwrite).toLowerCase(), r = str(onread).toLowerCase()
  if (w === 'woclr' || s === 'w1c' || s === 'woclr') return 'W1C'
  if (w === 'woset' || s === 'woset') return 'W1S'
  if (r === 'rclr' || s === 'rclr' || s === 'rc') return 'RC'
  if (r === 'rset' || s === 'rset') return 'RS'
  return new Map([['r','RO'],['ro','RO'],['rw','RW'],['w','WO'],['wo','WO']]).get(s) ?? s.toUpperCase()
}
export function diagnose(registers: Register[]): Diagnostic[] {
  const out: Diagnostic[] = [], names = new Set<string>()
  const intervals = new Map<string | undefined, {start: bigint; end: bigint; index: number}[]>()
  const add = (i: number, fields: string[], code: string, message: string) => out.push({register: registers[i].name, registerIndex: i, fields, code, message})
  for (const [i, reg] of registers.entries()) {
    if (names.has(reg.name)) add(i, [], 'duplicate-register', `Duplicate register name ${reg.name}`)
    names.add(reg.name)
    const validWidth = Number.isInteger(reg.width) && reg.width >= 1 && reg.width <= 64
    if (!validWidth) add(i, [], 'invalid-width', `Register width ${reg.width} is outside 1–64 bits`)
    const offset = reg.offset === 'auto' ? undefined : literal(reg.offset)
    if (reg.offset !== 'auto' && (offset === undefined || offset < 0n)) add(i, [], 'invalid-offset', `Invalid offset ${reg.offset}`)
    else if (offset !== undefined && validWidth) {
      const size = BigInt(Math.ceil(reg.width / 8))
      const alignment = reg.accesswidth === 32 && reg.width === 64 ? 4n : size
      if (offset % alignment !== 0n) add(i, [], 'misaligned-offset', `Offset ${reg.offset} is not aligned to ${alignment} bytes`)
      const group = intervals.get(reg.addressSpace) ?? []; group.push({start: offset, end: offset + size, index: i}); intervals.set(reg.addressSpace, group)
    }
    const fieldNames = new Set<string>()
    const fields = reg.fields.map((f, index) => ({f, index})).filter(({f}) => Number.isInteger(f.lsb) && Number.isInteger(f.msb) && f.lsb <= f.msb).sort((a,b) => a.f.lsb-b.f.lsb || a.index-b.index)
    for (const f of reg.fields) {
      if (fieldNames.has(f.name)) add(i, [f.name], 'duplicate-field', `Duplicate field name ${f.name}`)
      fieldNames.add(f.name)
      if (!Number.isInteger(f.lsb) || !Number.isInteger(f.msb) || f.lsb < 0 || f.msb < f.lsb || f.msb >= reg.width) add(i, [f.name], 'out-of-range', `${f.name} [${f.msb}:${f.lsb}] is outside ${reg.width} bits`)
    }
    let active: typeof fields[number] | undefined
    for (const entry of fields) {
      if (active && entry.f.lsb <= active.f.msb) add(i, [active.f.name, entry.f.name], 'overlap', `${active.f.name} overlaps ${entry.f.name}`)
      if (!active || entry.f.msb > active.f.msb) active = entry
    }
  }
  for (const group of intervals.values()) {
    group.sort((a,b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.index-b.index)
    let active: typeof group[number] | undefined
    for (const entry of group) {
      if (active && entry.start < active.end) add(entry.index, [], 'address-overlap', `${registers[entry.index].name} overlaps address range of ${registers[active.index].name}`)
      if (!active || entry.end > active.end) active = entry
    }
  }
  return out
}
function fromJson(text: string, warnings: Diagnostic[]): Register[] {
  const root = JSON.parse(text); const list = Array.isArray(root) ? root : root?.registers
  if (!Array.isArray(list)) throw new Error('Expected a registers array')
  return list.map((r: any, index: number) => {
    const check = (value: unknown, label: string) => { if (typeof value === 'number' && !Number.isSafeInteger(value)) warnings.push({register: str(r?.name, '(unnamed)'), registerIndex: index, fields: [], code: 'unsafe-number', message: `${label} is an unsafe JSON number; quote it to preserve precision`}) }
    check(r?.offset ?? r?.addressOffset ?? r?.address, 'Offset'); check(r?.reset ?? r?.resetValue, 'Reset')
    if (!r || typeof r !== 'object' || Array.isArray(r) || !Array.isArray(r.fields)) throw new Error('Each register needs a fields array')
    return { accesswidth: r.accesswidth == null ? undefined : integer(r.accesswidth), name: str(r.name, '(unnamed)'), offset: str(r.offset ?? r.addressOffset ?? r.address, 'auto'), width: integer(r.width ?? r.regwidth ?? 32), reset: str(r.reset ?? r.resetValue, '—'), description: str(r.description ?? r.desc), fields: r.fields.map((f: any) => {
      if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('Each field must be an object')
      check(f.reset, `Field ${str(f.name)} reset`)
      return { name: str(f.name, '(unnamed)'), msb: integer(f.msb ?? f.high ?? f.bit), lsb: integer(f.lsb ?? f.low ?? f.bit), access: access(f.access ?? f.sw, f.onwrite, f.onread), reset: str(f.reset, '—'), description: str(f.description ?? f.desc) }
    }) }
  })
}
type Block = { kind: string; typeName: string; tail: string; props: Map<string,string>; children: Block[] }
function fromRdl(input: string): Register[] {
  // Strip comments in one pass, preserving quoted strings and token boundaries.
  let cleaned = '', i = 0
  while (i < input.length) {
    const c = input[i]
    if (c === '"') {
      const start = i++
      while (i < input.length && input[i] !== '"') { if (input[i] === '\\') i++; i++ }
      if (i >= input.length) throw new Error('Unclosed string')
      cleaned += input.slice(start, ++i)
    } else if (c === '/' && input[i+1] === '/') {
      i += 2; while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i++
      cleaned += ' '
    } else if (c === '/' && input[i+1] === '*') {
      i += 2; while (i < input.length && !(input[i] === '*' && input[i+1] === '/')) i++
      if (i >= input.length) throw new Error('Unclosed block comment')
      i += 2; cleaned += ' '
    } else { cleaned += c; i++ }
  }
  const tokens = cleaned.match(/"(?:\\[\s\S]|[^"\\])*"|[{};]|[^{};"/]+|\//g) ?? []
  let cursor = 0
  function read(kind = '', typeName = ''): Block {
    const block: Block = { kind, typeName, tail: '', props: new Map(), children: [] }; let buf = '', child: Block | undefined
    while (cursor < tokens.length) {
      const t = tokens[cursor++]
      if (t === '"' || t === '/*') throw new Error('Unclosed string or comment')
      if (t.startsWith('//') || t.startsWith('/*')) { buf += ' '; continue }
      if (t === '{') { const m = buf.trim().match(/^(?:(?:external|internal)\s+)?(\w+)(?:\s+(\w+))?$/); if (!m || child) throw new Error('Unsupported block: ' + buf.trim()); child = read(m[1], m[2] || ''); buf = '' }
      else if (t === ';') { if (child) { child.tail = buf.trim(); block.children.push(child); child = undefined } else { const m = buf.trim().match(/^((?:default\s+)?\w+)\s*=\s*([\s\S]+)$/); if (m) { const v = m[2].trim(); block.props.set(m[1].replace(/\s+/, ' '), v.startsWith('"') ? v.slice(1,-1).replace(/\\(["\\])/g, '$1') : v) } else if (/^(woclr|rclr|woset|rset|singlepulse|intr)$/.test(buf.trim())) block.props.set(buf.trim(), 'true'); else if (buf.trim()) throw new Error('Unsupported declaration: ' + buf.trim()) } buf = '' }
      else if (t === '}') { if (!kind || child || buf.trim()) throw new Error('Unexpected closing brace or missing semicolon'); return block }
      else buf += t
    }
    if (kind || child || buf.trim()) throw new Error('Unclosed block or missing semicolon')
    return block
  }
  const root = read(), registers: Register[] = []
  function visit(parent: Block, path: string, base: bigint, space: string | undefined, inheritedWidth: number, inheritedSw?: string) {
    const width = parent.props.has('default regwidth') ? integer(parent.props.get('default regwidth')) : inheritedWidth
    const sw = parent.props.get('default sw') ?? inheritedSw
    for (const block of parent.children) {
      if (!['addrmap','regfile','reg'].includes(block.kind)) continue
      const m = block.tail.match(/^([A-Za-z_]\w*)\s*(?:@\s*(\S+))?$/)
      if (block.kind !== 'reg' && !block.tail && parent === root && root.children.length === 1 && block.kind === 'addrmap') { visit(block, '', 0n, undefined, width, sw); continue }
      const name = m?.[1] ?? (block.kind !== 'reg' && !block.tail ? block.typeName : '')
      if (!name) throw new Error('Unsupported ' + block.kind + ' declaration: ' + block.tail)
      const off = m?.[2], n = off === undefined ? undefined : literal(off)
      if (block.kind !== 'reg') {
        if (off !== undefined && (n === undefined || n < 0n)) throw new Error('Invalid container offset: ' + off)
        const prefix = path + name + '.'
        visit(block, prefix, n === undefined ? 0n : base + n, n === undefined ? prefix : space, width, sw)
      } else {
        let nextBit = 0
        const fields = block.children.filter(c => c.kind === 'field').map(f => {
          const fm = f.tail.match(/^([A-Za-z_]\w*)\s*\[\s*([^\s:\]]+)\s*(?::\s*([^\s:\]]+)\s*)?\]\s*(?:=\s*(\S+))?$/)
          if (!fm) throw new Error('Unsupported field declaration: ' + f.tail)
          const a = integer(fm[2]), b = fm[3] === undefined ? nextBit : integer(fm[3]); if (!Number.isInteger(a) || !Number.isInteger(b) || (fm[3] === undefined && a <= 0)) throw new Error('Invalid field width or index: ' + f.tail)
          const msb = fm[3] === undefined ? b + a - 1 : Math.max(a,b), lsb = fm[3] === undefined ? b : Math.min(a,b); nextBit = Math.max(nextBit, msb + 1)
          const enabled = (key: string) => f.props.get(key)?.toLowerCase() === 'true'
          const write = enabled('woclr') ? 'woclr' : enabled('woset') ? 'woset' : f.props.get('onwrite')
          const read = enabled('rclr') ? 'rclr' : enabled('rset') ? 'rset' : f.props.get('onread')
          return { name: fm[1], msb, lsb, flags: ['singlepulse','intr'].filter(enabled), access: access(f.props.get('sw') ?? block.props.get('default sw') ?? sw, write, read), reset: fm[4] ?? f.props.get('reset') ?? '—', description: f.props.get('desc') ?? '' }
        })
        registers.push({accesswidth: block.props.has('accesswidth') ? integer(block.props.get('accesswidth')) : undefined, name: path + name, offset: off === undefined ? 'auto' : n !== undefined && n >= 0n && base !== 0n ? '0x' + (base+n).toString(16) : off, addressSpace: space, width: block.props.has('regwidth') ? integer(block.props.get('regwidth')) : width, reset: block.props.get('reset') ?? '—', description: block.props.get('desc') ?? '', fields})
      }
    }
  }
  visit(root, '', 0n, undefined, 32)
  if (!registers.length && root.children.length) throw new Error('No inline reg blocks found')
  return registers
}
export function parse(input: string): Result {
  try { const text = input.replace(/^\uFEFF/, ''); const warnings: Diagnostic[] = []; const registers = /^[\s]*[\[{]/.test(text) ? fromJson(text, warnings) : fromRdl(text); return { registers, diagnostics: [...warnings, ...diagnose(registers)] } }
  catch (e) { return { registers: [], diagnostics: [{ register: '', fields: [], code: 'parse-error', message: e instanceof Error ? e.message : String(e) }] } }
}
