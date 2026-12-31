export type Field = { name: string; msb: number; lsb: number; access: string; reset: string; description: string; flags?: string[] }
export type Register = { name: string; offset: string; width: number; reset: string; description: string; fields: Field[]; addressSpace?: string; accesswidth?: number }
export type Diagnostic = { register: string; registerIndex?: number; fields: string[]; code: string; message: string }
export type Result = { registers: Register[]; diagnostics: Diagnostic[] }

const MAX_REGISTERS = 20000
const MAX_DEPTH = 32
const COMPONENT_KINDS = new Set(['addrmap', 'regfile', 'reg', 'field'])
const SHORTHAND_BOOL_PROPS = new Set([
  'woclr', 'rclr', 'woset', 'rset', 'singlepulse', 'intr',
  'sticky', 'stickybit', 'swmod', 'swacc', 'we', 'wel',
  'counter', 'shared', 'donttest', 'dontcompare',
  'lsb0', 'msb0', 'bigendian', 'littleendian'
])

const str = (x: unknown, fallback = '') => x == null ? fallback : String(x)

function literal(x: unknown): bigint | undefined {
  if (typeof x === 'number') return Number.isSafeInteger(x) ? BigInt(x) : undefined
  if (typeof x !== 'string') return undefined
  const m = x.trim().match(/^(-?)(?:(?:\d+)?'([hbod])|0([xbo]))?([\da-f][\da-f_]*)$/i)
  if (!m) return undefined
  const radix = (m[2] || m[3] || 'd').toLowerCase()
  try {
    const n = BigInt((radix === 'd' ? '' : radix === 'h' ? '0x' : '0' + radix) + m[4].replace(/_/g, ''))
    return m[1] ? -n : n
  } catch { return undefined }
}

function integer(x: unknown): number {
  const n = literal(x)
  return n !== undefined && n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : NaN
}

function toSafeInt(n: bigint): number {
  return n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : NaN
}

function access(sw: unknown, onwrite?: unknown, onread?: unknown): string {
  const s = str(sw, 'rw').toLowerCase(), w = str(onwrite).toLowerCase(), r = str(onread).toLowerCase()
  if (w === 'woclr' || s === 'w1c' || s === 'woclr') return 'W1C'
  if (w === 'woset' || s === 'woset') return 'W1S'
  if (r === 'rclr' || s === 'rclr' || s === 'rc') return 'RC'
  if (r === 'rset' || s === 'rset') return 'RS'
  return new Map([['r', 'RO'], ['ro', 'RO'], ['rw', 'RW'], ['w', 'WO'], ['wo', 'WO']]).get(s) ?? s.toUpperCase()
}

export function diagnose(registers: Register[]): Diagnostic[] {
  const out: Diagnostic[] = [], names = new Set<string>()
  const intervals = new Map<string | undefined, { start: bigint; end: bigint; index: number }[]>()
  const add = (i: number, fields: string[], code: string, message: string) =>
    out.push({ register: registers[i].name, registerIndex: i, fields, code, message })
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
      const group = intervals.get(reg.addressSpace) ?? []
      group.push({ start: offset, end: offset + size, index: i })
      intervals.set(reg.addressSpace, group)
    }
    const fieldNames = new Set<string>()
    const fields = reg.fields
      .map((f, index) => ({ f, index }))
      .filter(({ f }) => Number.isInteger(f.lsb) && Number.isInteger(f.msb) && f.lsb <= f.msb)
      .sort((a, b) => a.f.lsb - b.f.lsb || a.index - b.index)
    for (const f of reg.fields) {
      if (fieldNames.has(f.name)) add(i, [f.name], 'duplicate-field', `Duplicate field name ${f.name}`)
      fieldNames.add(f.name)
      if (!Number.isInteger(f.lsb) || !Number.isInteger(f.msb) || f.lsb < 0 || f.msb < f.lsb || f.msb >= reg.width) {
        add(i, [f.name], 'out-of-range', `${f.name} [${f.msb}:${f.lsb}] is outside ${reg.width} bits`)
      }
    }
    let active: typeof fields[number] | undefined
    for (const entry of fields) {
      if (active && entry.f.lsb <= active.f.msb) add(i, [active.f.name, entry.f.name], 'overlap', `${active.f.name} overlaps ${entry.f.name}`)
      if (!active || entry.f.msb > active.f.msb) active = entry
    }
  }
  for (const group of intervals.values()) {
    group.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.index - b.index)
    let active: typeof group[number] | undefined
    for (const entry of group) {
      if (active && entry.start < active.end) {
        add(entry.index, [], 'address-overlap', `${registers[entry.index].name} overlaps address range of ${registers[active.index].name}`)
      }
      if (!active || entry.end > active.end) active = entry
    }
  }
  return out
}

function fromJson(text: string, warnings: Diagnostic[]): Register[] {
  const root = JSON.parse(text)
  const list = Array.isArray(root) ? root : root?.registers
  if (!Array.isArray(list)) throw new Error('Expected a registers array')
  return list.map((r: any, index: number) => {
    const check = (value: unknown, label: string) => {
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        warnings.push({
          register: str(r?.name, '(unnamed)'),
          registerIndex: index,
          fields: [],
          code: 'unsafe-number',
          message: `${label} is an unsafe JSON number; quote it to preserve precision`
        })
      }
    }
    check(r?.offset ?? r?.addressOffset ?? r?.address, 'Offset')
    check(r?.reset ?? r?.resetValue, 'Reset')
    if (!r || typeof r !== 'object' || Array.isArray(r) || !Array.isArray(r.fields)) {
      throw new Error('Each register needs a fields array')
    }
    return {
      accesswidth: r.accesswidth == null ? undefined : integer(r.accesswidth),
      name: str(r.name, '(unnamed)'),
      offset: str(r.offset ?? r.addressOffset ?? r.address, 'auto'),
      width: integer(r.width ?? r.regwidth ?? 32),
      reset: str(r.reset ?? r.resetValue, '—'),
      description: str(r.description ?? r.desc),
      fields: r.fields.map((f: any) => {
        if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('Each field must be an object')
        check(f.reset, `Field ${str(f.name)} reset`)
        return {
          name: str(f.name, '(unnamed)'),
          msb: integer(f.msb ?? f.high ?? f.bit),
          lsb: integer(f.lsb ?? f.low ?? f.bit),
          access: access(f.access ?? f.sw, f.onwrite, f.onread),
          reset: str(f.reset, '—'),
          description: str(f.description ?? f.desc)
        }
      })
    }
  })
}

// --- Expression Evaluator (BigInt arithmetic, boolean, string, $clog2) ---

type ExprValue =
  | { kind: 'num'; value: bigint }
  | { kind: 'bool'; value: boolean }
  | { kind: 'str'; value: string }

type ParamEnv = Map<string, ExprValue>

type ExprTok = { kind: 'num' | 'str' | 'id' | 'op'; text: string }

function unescapeString(quoted: string): string {
  return quoted.slice(1, -1).replace(/\\(["\\nrt])/g, (_, ch: string) =>
    ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch
  )
}

function tokenizeExpr(src: string): ExprTok[] {
  const toks: ExprTok[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === '"') {
      const start = i++
      while (i < src.length && src[i] !== '"') { if (src[i] === '\\') i++; i++ }
      if (i >= src.length) throw new Error('Unclosed string in expression')
      toks.push({ kind: 'str', text: src.slice(start, ++i) })
      continue
    }
    const rest = src.slice(i)
    const numMatch = rest.match(/^(?:(?:\d+)?'[hHbBoOdD][\da-fA-F][\da-fA-F_]*|0[xX][\da-fA-F][\da-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|\d[\d_]*)/)
    if (numMatch) {
      toks.push({ kind: 'num', text: numMatch[0] })
      i += numMatch[0].length
      continue
    }
    const idMatch = rest.match(/^\$?[A-Za-z_]\w*/)
    if (idMatch) {
      toks.push({ kind: 'id', text: idMatch[0] })
      i += idMatch[0].length
      continue
    }
    const two = src.slice(i, i + 2)
    if (['**', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      toks.push({ kind: 'op', text: two })
      i += 2
      continue
    }
    if ('+-*/%&|^~!<>=?:(),'.includes(c)) {
      toks.push({ kind: 'op', text: c })
      i++
      continue
    }
    throw new Error(`Unexpected token in expression: ${src.slice(i)}`)
  }
  return toks
}

function asNum(v: ExprValue, ctx: string): bigint {
  if (v.kind === 'num') return v.value
  if (v.kind === 'bool') return v.value ? 1n : 0n
  throw new Error(`Expected numeric value in ${ctx}`)
}

function asBool(v: ExprValue): boolean {
  if (v.kind === 'bool') return v.value
  if (v.kind === 'num') return v.value !== 0n
  return v.value.length > 0
}

function evalExpr(src: string, env: ParamEnv): ExprValue {
  const toks = tokenizeExpr(src)
  if (!toks.length) throw new Error('Empty expression')
  let pos = 0
  let evaluating = true
  const skipped: ExprValue = { kind: 'num', value: 0n }
  function withEvaluation<T>(enabled: boolean, fn: () => T): T {
    const previous = evaluating
    evaluating = previous && enabled
    try { return fn() } finally { evaluating = previous }
  }
  const peek = () => toks[pos]
  const eat = (text?: string) => {
    const t = toks[pos]
    if (!t || (text !== undefined && t.text !== text)) {
      throw new Error(`Unexpected token in expression "${src}"`)
    }
    pos++
    return t
  }

  function parseTernary(): ExprValue {
    const cond = parseLogOr()
    if (peek()?.kind === 'op' && peek()?.text === '?') {
      eat('?')
      const condition = evaluating && asBool(cond)
      const tBranch = withEvaluation(condition, parseTernary)
      eat(':')
      const fBranch = withEvaluation(!condition, parseTernary)
      return evaluating ? (condition ? tBranch : fBranch) : skipped
    }
    return cond
  }

  function parseLogOr(): ExprValue {
    let left = parseLogAnd()
    while (peek()?.kind === 'op' && peek()?.text === '||') {
      eat('||')
      const truth = evaluating && asBool(left)
      const right = withEvaluation(!truth, parseLogAnd)
      left = evaluating ? { kind: 'bool', value: truth || asBool(right) } : skipped
    }
    return left
  }

  function parseLogAnd(): ExprValue {
    let left = parseBitOr()
    while (peek()?.kind === 'op' && peek()?.text === '&&') {
      eat('&&')
      const truth = evaluating && asBool(left)
      const right = withEvaluation(truth, parseBitOr)
      left = evaluating ? { kind: 'bool', value: truth && asBool(right) } : skipped
    }
    return left
  }

  function parseBitOr(): ExprValue {
    let left = parseBitXor()
    while (peek()?.kind === 'op' && peek()?.text === '|') {
      eat('|')
      const right = parseBitXor()
      if (!evaluating) { left = skipped; continue }
      left = { kind: 'num', value: asNum(left, src) | asNum(right, src) }
    }
    return left
  }

  function parseBitXor(): ExprValue {
    let left = parseBitAnd()
    while (peek()?.kind === 'op' && peek()?.text === '^') {
      eat('^')
      const right = parseBitAnd()
      if (!evaluating) { left = skipped; continue }
      left = { kind: 'num', value: asNum(left, src) ^ asNum(right, src) }
    }
    return left
  }

  function parseBitAnd(): ExprValue {
    let left = parseEq()
    while (peek()?.kind === 'op' && peek()?.text === '&') {
      eat('&')
      const right = parseEq()
      if (!evaluating) { left = skipped; continue }
      left = { kind: 'num', value: asNum(left, src) & asNum(right, src) }
    }
    return left
  }

  function parseEq(): ExprValue {
    let left = parseRel()
    while (peek()?.kind === 'op' && (peek()?.text === '==' || peek()?.text === '!=')) {
      const op = eat().text
      const right = parseRel()
      if (!evaluating) { left = skipped; continue }
      let eq: boolean
      if (left.kind === 'str' && right.kind === 'str') eq = left.value === right.value
      else eq = asNum(left, src) === asNum(right, src)
      left = { kind: 'bool', value: op === '==' ? eq : !eq }
    }
    return left
  }

  function parseRel(): ExprValue {
    let left = parseShift()
    while (peek()?.kind === 'op' && ['<', '<=', '>', '>='].includes(peek()!.text)) {
      const op = eat().text
      const right = parseShift()
      if (!evaluating) { left = skipped; continue }
      const a = asNum(left, src), b = asNum(right, src)
      left = {
        kind: 'bool',
        value: op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b
      }
    }
    return left
  }

  function parseShift(): ExprValue {
    let left = parseAdd()
    while (peek()?.kind === 'op' && (peek()?.text === '<<' || peek()?.text === '>>')) {
      const op = eat().text
      const right = parseAdd()
      if (!evaluating) { left = skipped; continue }
      const a = asNum(left, src), b = asNum(right, src)
      if (b < 0n || b > 256n) throw new Error(`Invalid shift amount in "${src}"`)
      left = { kind: 'num', value: op === '<<' ? a << b : a >> b }
    }
    return left
  }

  function parseAdd(): ExprValue {
    let left = parseMul()
    while (peek()?.kind === 'op' && (peek()?.text === '+' || peek()?.text === '-')) {
      const op = eat().text
      const right = parseMul()
      if (!evaluating) { left = skipped; continue }
      const a = asNum(left, src), b = asNum(right, src)
      left = { kind: 'num', value: op === '+' ? a + b : a - b }
    }
    return left
  }

  function parseMul(): ExprValue {
    let left = parsePow()
    while (peek()?.kind === 'op' && ['*', '/', '%'].includes(peek()!.text)) {
      const op = eat().text
      const right = parsePow()
      if (!evaluating) { left = skipped; continue }
      const a = asNum(left, src), b = asNum(right, src)
      if ((op === '/' || op === '%') && b === 0n) throw new Error(`Division by zero in "${src}"`)
      left = { kind: 'num', value: op === '*' ? a * b : op === '/' ? a / b : a % b }
    }
    return left
  }

  function parsePow(): ExprValue {
    const base = parseUnary()
    if (peek()?.kind === 'op' && peek()?.text === '**') {
      eat('**')
      const exp = parsePow()
      if (!evaluating) return skipped
      const a = asNum(base, src), b = asNum(exp, src)
      if (b < 0n || b > 256n) throw new Error(`Invalid exponent in "${src}"`)
      return { kind: 'num', value: a ** b }
    }
    return base
  }

  function parseUnary(): ExprValue {
    const t = peek()
    if (t?.kind === 'op' && ['+', '-', '~', '!'].includes(t.text)) {
      eat()
      const val = parseUnary()
      if (!evaluating) return skipped
      if (t.text === '!') return { kind: 'bool', value: !asBool(val) }
      const n = asNum(val, src)
      return { kind: 'num', value: t.text === '+' ? n : t.text === '-' ? -n : ~n }
    }
    return parsePrimary()
  }

  function parsePrimary(): ExprValue {
    const t = peek()
    if (!t) throw new Error(`Unexpected end of expression "${src}"`)
    if (t.kind === 'op' && t.text === '(') {
      eat('(')
      const val = parseTernary()
      eat(')')
      return val
    }
    if (t.kind === 'num') {
      eat()
      const n = literal(t.text)
      if (n === undefined) throw new Error(`Invalid numeric literal: ${t.text}`)
      return { kind: 'num', value: n }
    }
    if (t.kind === 'str') {
      eat()
      return { kind: 'str', value: unescapeString(t.text) }
    }
    if (t.kind === 'id') {
      eat()
      if (t.text === 'true') return { kind: 'bool', value: true }
      if (t.text === 'false') return { kind: 'bool', value: false }
      if (t.text === '$clog2' && peek()?.kind === 'op' && peek()?.text === '(') {
        eat('(')
        const argValue = parseTernary()
        eat(')')
        if (!evaluating) return skipped
        const arg = asNum(argValue, src)
        if (arg < 0n) throw new Error(`Invalid $clog2 argument in "${src}"`)
        if (arg <= 1n) return { kind: 'num', value: 0n }
        return { kind: 'num', value: BigInt((arg - 1n).toString(2).length) }
      }
      if (!evaluating) return skipped
      if (env.has(t.text)) return env.get(t.text)!
      throw new Error(`Unknown identifier "${t.text}" in "${src}"`)
    }
    throw new Error(`Unexpected token "${t.text}" in "${src}"`)
  }

  const value = parseTernary()
  if (pos !== toks.length) throw new Error(`Trailing tokens in expression "${src}"`)
  return value
}

function evalBigInt(src: string, env: ParamEnv): bigint {
  return asNum(evalExpr(src, env), src)
}

function evalInt(src: string, env: ParamEnv): number {
  return toSafeInt(evalBigInt(src, env))
}

function evalParamExpr(src: string, env: ParamEnv): ExprValue {
  const trimmed = src.trim()
  try {
    return evalExpr(trimmed, env)
  } catch (e) {
    if (/^[A-Za-z_]\w*$/.test(trimmed)) return { kind: 'str', value: trimmed }
    throw e
  }
}

function evalStringProp(raw: string | undefined, env: ParamEnv, fallback = ''): string {
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeString(trimmed)
  }
  const v = evalParamExpr(trimmed, env)
  if (v.kind === 'str') return v.value
  if (v.kind === 'bool') return v.value ? 'true' : 'false'
  return v.value.toString()
}

function evalBoolProp(raw: string | undefined, env: ParamEnv): boolean | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  return asBool(evalExpr(trimmed, env))
}

function evalResetExpr(raw: string, env: ParamEnv): string {
  const trimmed = raw.trim()
  if (literal(trimmed) !== undefined) return trimmed
  const v = evalExpr(trimmed, env)
  if (v.kind === 'num') {
    if (v.value < 0n) return v.value.toString()
    return v.value >= 10n ? '0x' + v.value.toString(16) : v.value.toString()
  }
  if (v.kind === 'bool') return v.value ? '1' : '0'
  return v.value
}

// --- Balancing / Splitting Utilities ---

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = []
  let start = 0, paren = 0, bracket = 0, brace = 0, i = 0
  while (i < input.length) {
    const c = input[i]
    if (c === '"') {
      i++
      while (i < input.length && input[i] !== '"') { if (input[i] === '\\') i++; i++ }
      i++
      continue
    }
    if (c === '(') paren++
    else if (c === ')') paren--
    else if (c === '[') bracket++
    else if (c === ']') bracket--
    else if (c === '{') brace++
    else if (c === '}') brace--
    else if (paren === 0 && bracket === 0 && brace === 0 && input.startsWith(sep, i)) {
      parts.push(input.slice(start, i))
      i += sep.length
      start = i
      continue
    }
    i++
  }
  parts.push(input.slice(start))
  return parts
}

function findMatchingClose(input: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0, i = openIdx
  while (i < input.length) {
    const c = input[i]
    if (c === '"') {
      i++
      while (i < input.length && input[i] !== '"') { if (input[i] === '\\') i++; i++ }
      if (i >= input.length) throw new Error('Unclosed string')
      i++
      continue
    }
    if (c === openCh) depth++
    else if (c === closeCh) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  throw new Error(`Unclosed ${openCh}`)
}

function splitRangeColon(inner: string): [string, string] | [string] {
  let paren = 0, bracket = 0, ternary = 0, splitAt = -1, i = 0
  while (i < inner.length) {
    const c = inner[i]
    if (c === '"') {
      i++
      while (i < inner.length && inner[i] !== '"') { if (inputChar(inner, i) === '\\') i++; i++ }
      i++
      continue
    }
    if (c === '(') paren++
    else if (c === ')') paren--
    else if (c === '[') bracket++
    else if (c === ']') bracket--
    else if (paren === 0 && bracket === 0) {
      if (c === '?') ternary++
      else if (c === ':') {
        if (ternary > 0) ternary--
        else if (splitAt === -1) splitAt = i
        else throw new Error(`Invalid bit range: [${inner}]`)
      }
    }
    i++
  }
  if (splitAt === -1) return [inner.trim()]
  return [inner.slice(0, splitAt).trim(), inner.slice(splitAt + 1).trim()]
}

function inputChar(s: string, i: number): string { return s[i] ?? '' }

// --- RDL AST & Parser ---

type ParamDef = { name: string; defaultExpr?: string }
type OverrideSeg = { name: string; idxExprs: string[] }
type PropOverride = { path: OverrideSeg[]; prop: string; rawValue: string }
type ResolvedOverride = { path: { name: string; indices: number[] }[]; prop: string; rawValue: string; env: ParamEnv }
type InstStmt = { typeName: string; paramOverrides: string; tail: string; rawStmt: string }

type Block = {
  kind: string
  typeName: string
  params: ParamDef[]
  tail: string
  props: Map<string, string>
  children: Block[]
  insts: InstStmt[]
  overrides: PropOverride[]
  order: Array<{ tag: 'block'; index: number } | { tag: 'inst'; index: number }>
}

function stripComments(input: string): string {
  let cleaned = '', i = 0
  while (i < input.length) {
    const c = input[i]
    if (c === '"') {
      const start = i++
      while (i < input.length && input[i] !== '"') { if (input[i] === '\\') i++; i++ }
      if (i >= input.length) throw new Error('Unclosed string')
      cleaned += input.slice(start, ++i)
    } else if (c === '/' && input[i + 1] === '/') {
      i += 2
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i++
      cleaned += ' '
    } else if (c === '/' && input[i + 1] === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++
      if (i >= input.length) throw new Error('Unclosed block comment')
      i += 2
      cleaned += ' '
    } else {
      cleaned += c
      i++
    }
  }
  return cleaned
}

function findFirstAssignEq(input: string): number {
  let paren = 0, bracket = 0, brace = 0, i = 0
  while (i < input.length) {
    const c = input[i]
    if (c === '"') {
      i++
      while (i < input.length && input[i] !== '"') { if (input[i] === '\\') i++; i++ }
      i++
      continue
    }
    if (c === '(') paren++
    else if (c === ')') paren--
    else if (c === '[') bracket++
    else if (c === ']') bracket--
    else if (c === '{') brace++
    else if (c === '}') brace--
    else if (paren === 0 && bracket === 0 && brace === 0 && c === '=') {
      const prev = input[i - 1], next = input[i + 1]
      if (next !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && prev !== '=') return i
    }
    i++
  }
  return -1
}

function parseParamDefs(raw: string): ParamDef[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const items = splitTopLevel(trimmed, ',')
  const defs: ParamDef[] = []
  for (const item of items) {
    const s = item.trim()
    if (!s) continue
    const eqIdx = findFirstAssignEq(s)
    const lhs = (eqIdx === -1 ? s : s.slice(0, eqIdx)).trim()
    const defaultExpr = eqIdx === -1 ? undefined : s.slice(eqIdx + 1).trim()
    if (eqIdx !== -1 && !defaultExpr) throw new Error('Invalid parameter declaration: ' + s)
    const idMatch = lhs.match(/([A-Za-z_]\w*)$/)
    if (!idMatch) throw new Error('Invalid parameter name: ' + s)
    defs.push({ name: idMatch[1], defaultExpr })
  }
  return defs
}

function parseBlockHeader(raw: string): { kind: string; typeName: string; params: ParamDef[] } {
  let s = raw.trim()
  s = s.replace(/^(?:external|internal)\s+/, '')
  const enumMatch = s.match(/^enum\s+([A-Za-z_]\w*)$/)
  if (enumMatch) return { kind: 'enum', typeName: enumMatch[1], params: [] }
  const km = s.match(/^(\w+)(?:\s+([A-Za-z_]\w*))?\s*([\s\S]*)$/)
  if (!km || !COMPONENT_KINDS.has(km[1])) throw new Error('Unsupported block: ' + raw.trim())
  const kind = km[1]
  const typeName = km[2] || ''
  const rest = km[3].trim()
  let params: ParamDef[] = []
  if (rest) {
    if (!rest.startsWith('#')) throw new Error('Unsupported block: ' + raw.trim())
    const afterHash = rest.slice(1).trim()
    if (!afterHash.startsWith('(')) throw new Error('Unsupported block: ' + raw.trim())
    const closeIdx = findMatchingClose(afterHash, 0, '(', ')')
    if (afterHash.slice(closeIdx + 1).trim()) throw new Error('Unsupported block: ' + raw.trim())
    params = parseParamDefs(afterHash.slice(1, closeIdx))
  }
  return { kind, typeName, params }
}

function parseOverrideStmt(stmt: string): PropOverride | undefined {
  const arrowParts = splitTopLevel(stmt, '->')
  if (arrowParts.length !== 2) return undefined
  const lhs = arrowParts[0].trim()
  const rhs = arrowParts[1].trim()
  if (!lhs || !rhs) throw new Error('Unsupported dynamic property assignment: ' + stmt)
  const segsRaw = splitTopLevel(lhs, '.')
  const path: OverrideSeg[] = []
  for (const seg of segsRaw) {
    const trimmed = seg.trim()
    const nm = trimmed.match(/^([A-Za-z_]\w*)/)
    if (!nm) throw new Error('Invalid dynamic property target: ' + stmt)
    let idx = nm[0].length
    const idxExprs: string[] = []
    while (idx < trimmed.length) {
      while (idx < trimmed.length && /\s/.test(trimmed[idx])) idx++
      if (idx >= trimmed.length) break
      if (trimmed[idx] !== '[') throw new Error('Invalid dynamic property target: ' + stmt)
      const close = findMatchingClose(trimmed, idx, '[', ']')
      idxExprs.push(trimmed.slice(idx + 1, close).trim())
      idx = close + 1
    }
    path.push({ name: nm[1], idxExprs })
  }
  const eqIdx = rhs.indexOf('=')
  if (eqIdx === -1) {
    if (!/^[A-Za-z_]\w*$/.test(rhs)) throw new Error('Invalid dynamic property assignment: ' + stmt)
    return { path, prop: rhs, rawValue: 'true' }
  }
  const prop = rhs.slice(0, eqIdx).trim()
  const rawValue = rhs.slice(eqIdx + 1).trim()
  if (!/^[A-Za-z_]\w*$/.test(prop) || !rawValue) throw new Error('Invalid dynamic property assignment: ' + stmt)
  return { path, prop, rawValue }
}

function parseInstStmt(stmt: string): InstStmt | undefined {
  let s = stmt.trim()
  s = s.replace(/^(?:external|internal)\s+/, '')
  const tm = s.match(/^([A-Za-z_]\w*)\s*([\s\S]*)$/)
  if (!tm) return undefined
  const typeName = tm[1]
  if (COMPONENT_KINDS.has(typeName) || typeName === 'default' || typeName === 'enum') return undefined
  let rest = tm[2].trim()
  if (!rest) return undefined
  let paramOverrides = ''
  if (rest.startsWith('#')) {
    const afterHash = rest.slice(1).trim()
    if (!afterHash.startsWith('(')) return undefined
    const closeIdx = findMatchingClose(afterHash, 0, '(', ')')
    paramOverrides = afterHash.slice(1, closeIdx)
    rest = afterHash.slice(closeIdx + 1).trim()
  }
  if (!rest || !/^[A-Za-z_]/.test(rest)) return undefined
  return { typeName, paramOverrides, tail: rest, rawStmt: stmt }
}

function parseRdlAst(input: string): Block {
  const cleaned = stripComments(input)
  const tokens = cleaned.match(/"(?:\\[\s\S]|[^"\\])*"|[{};]|[^{};"/]+|\//g) ?? []
  let cursor = 0

  function skipEnumBody(): void {
    let depth = 1
    while (cursor < tokens.length && depth > 0) {
      const t = tokens[cursor++]
      if (t === '{') depth++
      else if (t === '}') depth--
    }
    if (depth !== 0) throw new Error('Unclosed enum block')
  }

  function read(kind = '', typeName = '', params: ParamDef[] = []): Block {
    const block: Block = { kind, typeName, params, tail: '', props: new Map(), children: [], insts: [], overrides: [], order: [] }
    let buf = '', child: Block | undefined, enumPending = false
    while (cursor < tokens.length) {
      const t = tokens[cursor++]
      if (t === '"' || t === '/*') throw new Error('Unclosed string or comment')
      if (t.startsWith('//') || t.startsWith('/*')) { buf += ' '; continue }
      if (t === '{') {
        if (child || enumPending) throw new Error('Unsupported block: ' + buf.trim())
        const header = parseBlockHeader(buf)
        buf = ''
        if (header.kind === 'enum') {
          skipEnumBody()
          enumPending = true
        } else {
          child = read(header.kind, header.typeName, header.params)
        }
      } else if (t === ';') {
        if (enumPending) {
          if (buf.trim()) throw new Error('Unsupported enum declaration: ' + buf.trim())
          enumPending = false
        } else if (child) {
          child.tail = buf.trim()
          block.order.push({ tag: 'block', index: block.children.length })
          block.children.push(child)
          child = undefined
        } else {
          const stmt = buf.trim()
          if (stmt) {
            const ov = parseOverrideStmt(stmt)
            if (ov) {
              block.overrides.push(ov)
            } else {
              const pm = stmt.match(/^((?:default\s+)?[A-Za-z_]\w*)\s*=\s*([\s\S]+)$/)
              if (pm) {
                block.props.set(pm[1].replace(/\s+/g, ' '), pm[2].trim())
              } else if (SHORTHAND_BOOL_PROPS.has(stmt)) {
                block.props.set(stmt, 'true')
              } else {
                const inst = parseInstStmt(stmt)
                if (inst) {
                  block.order.push({ tag: 'inst', index: block.insts.length })
                  block.insts.push(inst)
                } else {
                  throw new Error('Unsupported declaration: ' + stmt)
                }
              }
            }
          }
        }
        buf = ''
      } else if (t === '}') {
        if (!kind || child || enumPending || buf.trim()) throw new Error('Unexpected closing brace or missing semicolon')
        return block
      } else {
        buf += t
      }
    }
    if (kind || child || enumPending || buf.trim()) throw new Error('Unclosed block or missing semicolon')
    return block
  }

  return read()
}

// --- Instance Tail Parsers ---

type ComponentInstSpec = {
  name: string
  dimExprs: string[]
  offsetExpr?: string
  strideExpr?: string
  alignExpr?: string
}

function parseComponentInstList(tail: string, kind: string): ComponentInstSpec[] {
  const items = splitTopLevel(tail, ',')
  const specs: ComponentInstSpec[] = []
  for (const rawItem of items) {
    const s = rawItem.trim()
    if (!s) throw new Error(`Unsupported ${kind} declaration: ${tail}`)
    const nm = s.match(/^([A-Za-z_]\w*)/)
    if (!nm) throw new Error(`Unsupported ${kind} declaration: ${tail}`)
    const name = nm[1]
    let i = nm[0].length
    const dimExprs: string[] = []
    while (i < s.length) {
      while (i < s.length && /\s/.test(s[i])) i++
      if (i < s.length && s[i] === '[') {
        const close = findMatchingClose(s, i, '[', ']')
        dimExprs.push(s.slice(i + 1, close).trim())
        i = close + 1
      } else break
    }
    const rest = s.slice(i).trim()
    let offsetExpr: string | undefined, strideExpr: string | undefined, alignExpr: string | undefined
    if (rest) {
      const mods: { op: '@' | '+=' | '%='; start: number; end: number }[] = []
      let p = 0, paren = 0, bracket = 0
      while (p < rest.length) {
        const c = rest[p]
        if (c === '"') {
          p++
          while (p < rest.length && rest[p] !== '"') { if (rest[p] === '\\') p++; p++ }
          p++
          continue
        }
        if (c === '(') paren++
        else if (c === ')') paren--
        else if (c === '[') bracket++
        else if (c === ']') bracket--
        else if (paren === 0 && bracket === 0) {
          if (c === '@') { mods.push({ op: '@', start: p, end: p + 1 }); p++; continue }
          if (rest.startsWith('+=', p)) { mods.push({ op: '+=', start: p, end: p + 2 }); p += 2; continue }
          if (rest.startsWith('%=', p)) { mods.push({ op: '%=', start: p, end: p + 2 }); p += 2; continue }
        }
        p++
      }
      if (!mods.length || mods[0].start !== 0) throw new Error(`Unsupported ${kind} declaration: ${tail}`)
      for (let m = 0; m < mods.length; m++) {
        const val = rest.slice(mods[m].end, m + 1 < mods.length ? mods[m + 1].start : rest.length).trim()
        if (!val) throw new Error(`Unsupported ${kind} declaration: ${tail}`)
        if (mods[m].op === '@') {
          if (offsetExpr !== undefined) throw new Error(`Duplicate @ offset in ${kind} declaration: ${tail}`)
          offsetExpr = val
        } else if (mods[m].op === '+=') {
          if (strideExpr !== undefined) throw new Error(`Duplicate += stride in ${kind} declaration: ${tail}`)
          strideExpr = val
        } else {
          if (alignExpr !== undefined) throw new Error(`Duplicate %= alignment in ${kind} declaration: ${tail}`)
          alignExpr = val
        }
      }
    }
    specs.push({ name, dimExprs, offsetExpr, strideExpr, alignExpr })
  }
  return specs
}

type FieldInstSpec = {
  name: string
  range?: [string] | [string, string]
  resetExpr?: string
}

function parseFieldInstList(tail: string): FieldInstSpec[] {
  const items = splitTopLevel(tail, ',')
  const specs: FieldInstSpec[] = []
  for (const rawItem of items) {
    const s = rawItem.trim()
    if (!s) throw new Error('Unsupported field declaration: ' + tail)
    const nm = s.match(/^([A-Za-z_]\w*)/)
    if (!nm) throw new Error('Unsupported field declaration: ' + tail)
    const name = nm[1]
    let i = nm[0].length
    while (i < s.length && /\s/.test(s[i])) i++
    let range: [string] | [string, string] | undefined
    if (i < s.length && s[i] === '[') {
      const close = findMatchingClose(s, i, '[', ']')
      range = splitRangeColon(s.slice(i + 1, close))
      i = close + 1
      while (i < s.length && /\s/.test(s[i])) i++
    }
    let resetExpr: string | undefined
    if (i < s.length) {
      if (s[i] !== '=') throw new Error('Unsupported field declaration: ' + tail)
      resetExpr = s.slice(i + 1).trim()
      if (!resetExpr) throw new Error('Unsupported field declaration: ' + tail)
    }
    specs.push({ name, range, resetExpr })
  }
  return specs
}

// --- Elaboration ---

type TypeDefEntry = { block: Block; defEnv: ParamEnv; defTypes: TypeScope }
type TypeScope = Map<string, TypeDefEntry>

type Defaults = {
  regwidth: number
  accesswidth?: number
  sw?: string
  reset?: string
  onwrite?: string
  onread?: string
  alignment?: bigint
}

function applyParamOverrides(defs: ParamDef[], overrideRaw: string, defEnv: ParamEnv, callEnv: ParamEnv): ParamEnv {
  const env: ParamEnv = new Map(defEnv)
  const named = new Map<string, ExprValue>()
  const positional: ExprValue[] = []
  const trimmed = overrideRaw.trim()
  if (trimmed) {
    const items = splitTopLevel(trimmed, ',')
    for (const item of items) {
      const s = item.trim()
      if (!s) continue
      const nm = s.match(/^\.\s*([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/)
      if (nm) {
        named.set(nm[1], evalParamExpr(nm[2], callEnv))
      } else {
        positional.push(evalParamExpr(s, callEnv))
      }
    }
  }
  for (let i = 0; i < defs.length; i++) {
    const def = defs[i]
    if (named.has(def.name)) {
      env.set(def.name, named.get(def.name)!)
    } else if (i < positional.length) {
      env.set(def.name, positional[i])
    } else if (def.defaultExpr !== undefined) {
      env.set(def.name, evalParamExpr(def.defaultExpr, env))
    } else {
      throw new Error(`Missing required parameter: ${def.name}`)
    }
  }
  return env
}

function evaluateDims(dimExprs: string[], env: ParamEnv, context: string): number[] {
  const dims: number[] = []
  let total = 1
  for (const dExpr of dimExprs) {
    const n = evalInt(dExpr, env)
    if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid array dimension "${dExpr}" in ${context}`)
    total *= n
    if (total > MAX_REGISTERS) throw new Error(`Array size ${total} exceeds limit (${MAX_REGISTERS}) in ${context}`)
    dims.push(n)
  }
  return dims
}

function arrayTuples(dims: number[]): { tuple: number[]; suffix: string; linear: number }[] {
  if (!dims.length) return [{ tuple: [], suffix: '', linear: 0 }]
  const total = dims.reduce((a, b) => a * b, 1)
  const out: { tuple: number[]; suffix: string; linear: number }[] = []
  for (let linear = 0; linear < total; linear++) {
    const tuple = new Array<number>(dims.length)
    let rem = linear
    for (let d = dims.length - 1; d >= 0; d--) {
      tuple[d] = rem % dims[d]
      rem = Math.floor(rem / dims[d])
    }
    out.push({ tuple, suffix: tuple.map(x => `[${x}]`).join(''), linear })
  }
  return out
}

function collectReferencedTypes(block: Block, out: Set<string>): void {
  for (const inst of block.insts) out.add(inst.typeName)
  for (const child of block.children) collectReferencedTypes(child, out)
}

function fromRdl(input: string): Register[] {
  const root = parseRdlAst(input)
  const registers: Register[] = []
  let visitedRegCount = 0

  function resolveOverrides(overrides: PropOverride[], env: ParamEnv): ResolvedOverride[] {
    return overrides.map(ov => ({
      path: ov.path.map(seg => ({
        name: seg.name,
        indices: seg.idxExprs.map(e => {
          const v = evalInt(e, env)
          if (!Number.isInteger(v) || v < 0) throw new Error(`Invalid index "${e}" in dynamic property assignment`)
          return v
        })
      })),
      prop: ov.prop,
      rawValue: ov.rawValue,
      env
    }))
  }

  function matchOverrides(
    incoming: ResolvedOverride[],
    instName: string,
    tuple: number[]
  ): { direct: Map<string, { rawValue: string; env: ParamEnv }>; nested: ResolvedOverride[] } {
    const direct = new Map<string, { rawValue: string; env: ParamEnv }>()
    const nested: ResolvedOverride[] = []
    for (const ov of incoming) {
      const head = ov.path[0]
      if (!head || head.name !== instName) continue
      if (head.indices.length > 0) {
        if (head.indices.length !== tuple.length) continue
        if (!head.indices.every((v, idx) => v === tuple[idx])) continue
      }
      if (ov.path.length === 1) {
        direct.set(ov.prop, { rawValue: ov.rawValue, env: ov.env })
      } else {
        nested.push({ ...ov, path: ov.path.slice(1) })
      }
    }
    return { direct, nested }
  }

  function effectiveProp(
    props: Map<string, string>,
    direct: Map<string, { rawValue: string; env: ParamEnv }>,
    key: string,
    blockEnv: ParamEnv
  ): { raw: string; env: ParamEnv } | undefined {
    const ov = direct.get(key)
    if (ov) return { raw: ov.rawValue, env: ov.env }
    const v = props.get(key)
    if (v !== undefined) return { raw: v, env: blockEnv }
    return undefined
  }

  function computeChildDefaults(block: Block, env: ParamEnv, inherited: Defaults): Defaults {
    const next: Defaults = { ...inherited }
    if (block.props.has('default regwidth')) next.regwidth = evalInt(block.props.get('default regwidth')!, env)
    if (block.props.has('default accesswidth')) next.accesswidth = evalInt(block.props.get('default accesswidth')!, env)
    if (block.props.has('default sw')) next.sw = evalStringProp(block.props.get('default sw'), env)
    if (block.props.has('default reset')) next.reset = evalResetExpr(block.props.get('default reset')!, env)
    if (block.props.has('default onwrite')) next.onwrite = evalStringProp(block.props.get('default onwrite'), env)
    if (block.props.has('default onread')) next.onread = evalStringProp(block.props.get('default onread'), env)
    if (block.props.has('default alignment')) {
      const a = evalBigInt(block.props.get('default alignment')!, env)
      if (a <= 0n) throw new Error('Invalid default alignment: ' + block.props.get('default alignment'))
      next.alignment = a
    }
    return next
  }

  function buildScope(parent: Block, env: ParamEnv, outerTypes: TypeScope): TypeScope {
    const scope: TypeScope = new Map(outerTypes)
    for (const child of parent.children) {
      if (child.typeName) {
        scope.set(child.typeName, { block: child, defEnv: env, defTypes: scope })
      }
    }
    return scope
  }

  function elaborateField(
    fieldBlock: Block,
    fieldEnv: ParamEnv,
    callEnv: ParamEnv,
    spec: FieldInstSpec,
    nextBitRef: { value: number },
    regDefaults: Defaults,
    directOv: Map<string, { rawValue: string; env: ParamEnv }>
  ): Field | undefined {
    const isPresent = effectiveProp(fieldBlock.props, directOv, 'ispresent', fieldEnv)
    if (isPresent && evalBoolProp(isPresent.raw, isPresent.env) === false) return undefined

    let msb: number, lsb: number
    if (spec.range) {
      if (spec.range.length === 1) {
        const w = evalInt(spec.range[0], callEnv)
        if (!Number.isInteger(w) || w <= 0) throw new Error(`Invalid field width or index: ${spec.name}[${spec.range[0]}]`)
        lsb = nextBitRef.value
        msb = lsb + w - 1
      } else {
        const a = evalInt(spec.range[0], callEnv)
        const b = evalInt(spec.range[1], callEnv)
        if (!Number.isInteger(a) || !Number.isInteger(b)) {
          throw new Error(`Invalid field width or index: ${spec.name}[${spec.range[0]}:${spec.range[1]}]`)
        }
        msb = Math.max(a, b)
        lsb = Math.min(a, b)
      }
    } else {
      const fwProp = effectiveProp(fieldBlock.props, directOv, 'fieldwidth', fieldEnv)
      if (!fwProp) throw new Error('Unsupported field declaration: ' + spec.name)
      const w = evalInt(fwProp.raw, fwProp.env)
      if (!Number.isInteger(w) || w <= 0) throw new Error(`Invalid fieldwidth: ${fwProp.raw}`)
      lsb = nextBitRef.value
      msb = lsb + w - 1
    }
    nextBitRef.value = Math.max(nextBitRef.value, msb + 1)

    const boolEnabled = (key: string): boolean => {
      const p = effectiveProp(fieldBlock.props, directOv, key, fieldEnv)
      return p ? evalBoolProp(p.raw, p.env) === true : false
    }
    const onwriteProp = effectiveProp(fieldBlock.props, directOv, 'onwrite', fieldEnv)
    const onreadProp = effectiveProp(fieldBlock.props, directOv, 'onread', fieldEnv)
    const swProp = effectiveProp(fieldBlock.props, directOv, 'sw', fieldEnv)
    const resetProp = effectiveProp(fieldBlock.props, directOv, 'reset', fieldEnv)
    const descProp = effectiveProp(fieldBlock.props, directOv, 'desc', fieldEnv)

    const write = boolEnabled('woclr') ? 'woclr' : boolEnabled('woset') ? 'woset'
      : (onwriteProp ? evalStringProp(onwriteProp.raw, onwriteProp.env) : regDefaults.onwrite)
    const read = boolEnabled('rclr') ? 'rclr' : boolEnabled('rset') ? 'rset'
      : (onreadProp ? evalStringProp(onreadProp.raw, onreadProp.env) : regDefaults.onread)
    const swVal = swProp ? evalStringProp(swProp.raw, swProp.env) : regDefaults.sw
    const resetVal = spec.resetExpr !== undefined
      ? evalResetExpr(spec.resetExpr, callEnv)
      : resetProp ? evalResetExpr(resetProp.raw, resetProp.env)
      : regDefaults.reset ?? '—'
    const descVal = descProp ? evalStringProp(descProp.raw, descProp.env) : ''

    return {
      name: spec.name,
      msb,
      lsb,
      flags: ['singlepulse', 'intr'].filter(boolEnabled),
      access: access(swVal, write, read),
      reset: resetVal,
      description: descVal
    }
  }

  function elaborateReg(
    regBlock: Block,
    regEnv: ParamEnv,
    callEnv: ParamEnv,
    regTypes: TypeScope,
    path: string,
    base: bigint,
    space: string | undefined,
    defaults: Defaults,
    spec: ComponentInstSpec,
    incomingOverrides: ResolvedOverride[],
    out: Register[],
    countVisit: boolean
  ): void {
    const dims = evaluateDims(spec.dimExprs, callEnv, `${path}${spec.name}`)
    const tuples = arrayTuples(dims)
    const off = spec.offsetExpr !== undefined ? evalBigInt(spec.offsetExpr, callEnv) : undefined
    const explicitStride = spec.strideExpr !== undefined ? evalBigInt(spec.strideExpr, callEnv) : undefined
    const explicitAlign = spec.alignExpr !== undefined ? evalBigInt(spec.alignExpr, callEnv) : undefined
    if (explicitStride !== undefined && explicitStride <= 0n) {
      throw new Error(`Invalid register stride: ${spec.strideExpr}`)
    }
    if (explicitAlign !== undefined && explicitAlign <= 0n) {
      throw new Error(`Invalid register alignment: ${spec.alignExpr}`)
    }

    const innerTypes = buildScope(regBlock, regEnv, regTypes)
    const ownOverrides = resolveOverrides(regBlock.overrides, regEnv)
    const isScalarPlainLiteral = !dims.length && base === 0n && spec.offsetExpr !== undefined && literal(spec.offsetExpr) !== undefined

    for (const { tuple, suffix, linear } of tuples) {
      if (out.length >= MAX_REGISTERS) throw new Error(`Register count exceeds limit (${MAX_REGISTERS})`)
      const { direct, nested } = matchOverrides(incomingOverrides, spec.name, tuple)
      const isPresent = effectiveProp(regBlock.props, direct, 'ispresent', regEnv)
      if (isPresent && evalBoolProp(isPresent.raw, isPresent.env) === false) continue

      if (countVisit) visitedRegCount++

      const widthProp = effectiveProp(regBlock.props, direct, 'regwidth', regEnv)
      const width = widthProp ? evalInt(widthProp.raw, widthProp.env) : defaults.regwidth
      const awProp = effectiveProp(regBlock.props, direct, 'accesswidth', regEnv)
      const accesswidth = awProp ? evalInt(awProp.raw, awProp.env) : defaults.accesswidth
      const resetProp = effectiveProp(regBlock.props, direct, 'reset', regEnv)
      const descProp = effectiveProp(regBlock.props, direct, 'desc', regEnv)

      const regSize = BigInt(Math.max(1, Math.ceil((Number.isInteger(width) && width > 0 ? width : 32) / 8)))
      let stride = explicitStride ?? regSize
      if (explicitStride === undefined && explicitAlign !== undefined) {
        stride = ((regSize + explicitAlign - 1n) / explicitAlign) * explicitAlign
      }

      let offsetStr: string
      if (off === undefined) {
        offsetStr = 'auto'
      } else if (off < 0n) {
        offsetStr = off.toString()
      } else if (isScalarPlainLiteral) {
        offsetStr = spec.offsetExpr!.trim()
      } else {
        const totalOff = base + off + BigInt(linear) * stride
        offsetStr = '0x' + totalOff.toString(16)
      }

      const fieldDefaults = computeChildDefaults(regBlock, regEnv, defaults)
      const fieldOverrides = [...ownOverrides, ...nested]
      const fields: Field[] = []
      const nextBitRef = { value: 0 }

      for (const entry of regBlock.order) {
        if (entry.tag === 'block') {
          const child = regBlock.children[entry.index]
          if (child.kind !== 'field' || !child.tail) continue
          const fSpecs = parseFieldInstList(child.tail)
          const fEnv = applyParamOverrides(child.params, '', regEnv, regEnv)
          for (const fSpec of fSpecs) {
            const { direct: fDirect } = matchOverrides(fieldOverrides, fSpec.name, [])
            const f = elaborateField(child, fEnv, regEnv, fSpec, nextBitRef, fieldDefaults, fDirect)
            if (f) fields.push(f)
          }
        } else {
          const inst = regBlock.insts[entry.index]
          const def = innerTypes.get(inst.typeName)
          if (!def) throw new Error('Unsupported declaration: ' + inst.rawStmt)
          if (def.block.kind !== 'field') throw new Error(`Cannot instantiate ${def.block.kind} inside reg: ${inst.rawStmt}`)
          const fEnv = applyParamOverrides(def.block.params, inst.paramOverrides, def.defEnv, regEnv)
          const fSpecs = parseFieldInstList(inst.tail)
          for (const fSpec of fSpecs) {
            const { direct: fDirect } = matchOverrides(fieldOverrides, fSpec.name, [])
            const f = elaborateField(def.block, fEnv, regEnv, fSpec, nextBitRef, fieldDefaults, fDirect)
            if (f) fields.push(f)
          }
        }
      }

      out.push({
        accesswidth,
        name: path + spec.name + suffix,
        offset: offsetStr,
        addressSpace: space,
        width,
        reset: resetProp ? evalResetExpr(resetProp.raw, resetProp.env) : '—',
        description: descProp ? evalStringProp(descProp.raw, descProp.env) : '',
        fields
      })
    }
  }

  function elaborateContainerBody(
    container: Block,
    env: ParamEnv,
    outerTypes: TypeScope,
    path: string,
    base: bigint,
    space: string | undefined,
    inheritedDefaults: Defaults,
    incomingOverrides: ResolvedOverride[],
    out: Register[],
    countVisit: boolean,
    depth: number,
    placeImplicit = false
  ): void {
    if (depth > MAX_DEPTH) throw new Error(`Maximum hierarchy nesting depth (${MAX_DEPTH}) exceeded`)
    const scope = buildScope(container, env, outerTypes)
    const defaults = computeChildDefaults(container, env, inheritedDefaults)
    const allOverrides = [...resolveOverrides(container.overrides, env), ...incomingOverrides]

    let cursor = 0n
    const place = (spec: ComponentInstSpec, block: Block, childEnv: ParamEnv, run: (placed: ComponentInstSpec) => void) => {
      if (!placeImplicit) { run(spec); return }
      const start = out.length
      const placed = spec.offsetExpr === undefined ? { ...spec, offsetExpr: cursor.toString() } : spec
      run(placed)
      const members = out.slice(start)
      let align = spec.alignExpr !== undefined ? evalBigInt(spec.alignExpr, env) : undefined
      if (align === undefined && block.kind !== 'reg' && block.props.has('alignment')) align = evalBigInt(block.props.get('alignment')!, childEnv)
      if (align === undefined) {
        align = members.reduce((max, reg) => {
          const size = BigInt(Math.max(1, Math.ceil((reg.width > 0 ? reg.width : 32) / 8)))
          const natural = reg.width === 64 && reg.accesswidth === 32 ? 4n : size
          return natural > max ? natural : max
        }, 1n)
      }
      if (align <= 0n) throw new Error('Invalid component alignment')
      const shift = spec.offsetExpr === undefined ? ((cursor + align - 1n) / align) * align - cursor : 0n
      if (shift > 0n) for (const reg of members) {
        const offset = reg.addressSpace === space ? literal(reg.offset) : undefined
        if (offset !== undefined && offset >= 0n) reg.offset = '0x' + (offset + shift).toString(16)
      }
      let endOfMember = cursor
      for (const reg of members) {
        const offset = reg.addressSpace === space ? literal(reg.offset) : undefined
        if (offset !== undefined && offset >= base) {
          const end = offset - base + BigInt(Math.max(1, Math.ceil((reg.width > 0 ? reg.width : 32) / 8)))
          if (end > endOfMember) endOfMember = end
        }
      }
      if (block.kind !== 'reg' && members.length) endOfMember = ((endOfMember + align - 1n) / align) * align
      if (endOfMember > cursor) cursor = endOfMember
    }
    for (const entry of container.order) {
      if (entry.tag === 'block') {
        const child = container.children[entry.index]
        if (!['addrmap', 'regfile', 'reg'].includes(child.kind)) continue
        if (!child.tail) {
          if (!child.typeName) throw new Error('Unsupported ' + child.kind + ' declaration: ' + child.tail)
          continue
        }
        const specs = parseComponentInstList(child.tail, child.kind)
        const childEnv = applyParamOverrides(child.params, '', env, env)
        for (const spec of specs) {
          place(spec, child, childEnv, placed => {
            if (child.kind === 'reg') elaborateReg(child, childEnv, env, scope, path, base, space, defaults, placed, allOverrides, out, countVisit)
            else elaborateContainerInstance(child, childEnv, env, scope, path, base, space, defaults, placed, allOverrides, out, countVisit, depth + 1, placeImplicit)
          })
        }
      } else {
        const inst = container.insts[entry.index]
        const def = scope.get(inst.typeName)
        if (!def) throw new Error('Unsupported declaration: ' + inst.rawStmt)
        if (!['addrmap', 'regfile', 'reg'].includes(def.block.kind)) {
          throw new Error(`Cannot instantiate ${def.block.kind} inside ${container.kind || 'root'}: ${inst.rawStmt}`)
        }
        const childEnv = applyParamOverrides(def.block.params, inst.paramOverrides, def.defEnv, env)
        const specs = parseComponentInstList(inst.tail, def.block.kind)
        for (const spec of specs) {
          place(spec, def.block, childEnv, placed => {
            if (def.block.kind === 'reg') elaborateReg(def.block, childEnv, env, def.defTypes, path, base, space, defaults, placed, allOverrides, out, countVisit)
            else elaborateContainerInstance(def.block, childEnv, env, def.defTypes, path, base, space, defaults, placed, allOverrides, out, countVisit, depth + 1, placeImplicit)
          })
        }
      }
    }
  }

  function elaborateContainerInstance(
    block: Block,
    env: ParamEnv,
    callEnv: ParamEnv,
    types: TypeScope,
    path: string,
    base: bigint,
    space: string | undefined,
    defaults: Defaults,
    spec: ComponentInstSpec,
    incomingOverrides: ResolvedOverride[],
    out: Register[],
    countVisit: boolean,
    depth: number,
    placeImplicit = false
  ): void {
    if (depth > MAX_DEPTH) throw new Error(`Maximum hierarchy nesting depth (${MAX_DEPTH}) exceeded`)
    const dims = evaluateDims(spec.dimExprs, callEnv, `${path}${spec.name}`)
    const tuples = arrayTuples(dims)
    const off = spec.offsetExpr !== undefined ? evalBigInt(spec.offsetExpr, callEnv) : undefined
    if (off !== undefined && off < 0n) throw new Error('Invalid container offset: ' + spec.offsetExpr)
    const explicitStride = spec.strideExpr !== undefined ? evalBigInt(spec.strideExpr, callEnv) : undefined
    if (explicitStride !== undefined && explicitStride <= 0n) {
      throw new Error('Invalid container stride: ' + spec.strideExpr)
    }
    const explicitAlign = spec.alignExpr !== undefined ? evalBigInt(spec.alignExpr, callEnv) : undefined
    if (explicitAlign !== undefined && explicitAlign <= 0n) {
      throw new Error('Invalid container alignment: ' + spec.alignExpr)
    }

    let stride = explicitStride
    if (dims.length > 0 && stride === undefined) {
      const sample: Register[] = []
      const { direct, nested } = matchOverrides(incomingOverrides, spec.name, tuples[0].tuple)
      const isPresent = effectiveProp(block.props, direct, 'ispresent', env)
      if (!(isPresent && evalBoolProp(isPresent.raw, isPresent.env) === false)) {
        elaborateContainerBody(block, env, types, '', 0n, '__span__', defaults, nested, sample, false, depth + 1, true)
      }
      let maxEnd = 0n
      let naturalAlign = 1n
      for (const r of sample) {
        if (r.offset === 'auto' || r.addressSpace !== '__span__') continue
        const rOff = literal(r.offset)
        if (rOff !== undefined && rOff >= 0n) {
          const rSize = BigInt(Math.max(1, Math.ceil((Number.isInteger(r.width) && r.width > 0 ? r.width : 32) / 8)))
          if (rOff + rSize > maxEnd) maxEnd = rOff + rSize
          const rAlign = r.width === 64 && r.accesswidth === 32 ? 4n : rSize
          if (rAlign > naturalAlign) naturalAlign = rAlign
        }
      }
      const alignProp = block.props.get('alignment')
      const blockAlign = alignProp !== undefined ? evalBigInt(alignProp, env) : defaults.alignment
      const align = explicitAlign ?? blockAlign ?? naturalAlign
      if (align !== undefined && align > 0n && maxEnd > 0n) {
        maxEnd = ((maxEnd + align - 1n) / align) * align
      }
      stride = maxEnd
    }

    for (const { tuple, suffix, linear } of tuples) {
      const { direct, nested } = matchOverrides(incomingOverrides, spec.name, tuple)
      const isPresent = effectiveProp(block.props, direct, 'ispresent', env)
      if (isPresent && evalBoolProp(isPresent.raw, isPresent.env) === false) continue

      const prefix = path + spec.name + suffix + '.'
      let childBase: bigint
      let childSpace: string | undefined
      if (off !== undefined) {
        childBase = base + off + (dims.length > 0 ? BigInt(linear) * (stride ?? 0n) : 0n)
        childSpace = space
      } else if (dims.length > 0 && stride !== undefined && stride > 0n) {
        childBase = BigInt(linear) * stride
        childSpace = path + spec.name + '.'
      } else {
        childBase = 0n
        childSpace = prefix
      }
      elaborateContainerBody(block, env, types, prefix, childBase, childSpace, defaults, nested, out, countVisit, depth + 1, placeImplicit || dims.length > 0)
    }
  }

  // Root elaboration
  const rootEnv: ParamEnv = new Map()
  const rootScope = buildScope(root, rootEnv, new Map())
  const rootDefaults = computeChildDefaults(root, rootEnv, { regwidth: 32 })
  const rootOverrides = resolveOverrides(root.overrides, rootEnv)

  const hasExplicitRootInstances =
    root.insts.length > 0 ||
    root.children.some(c => Boolean(c.tail))

  if (hasExplicitRootInstances) {
    elaborateContainerBody(root, rootEnv, rootScope, '', 0n, undefined, rootDefaults, [], registers, true, 0)
  } else {
    const referenced = new Set<string>()
    collectReferencedTypes(root, referenced)
    const rootAddrmaps = root.children.filter(c => c.kind === 'addrmap' && !c.tail)
    const topAddrmaps = rootAddrmaps.filter(c => !c.typeName || !referenced.has(c.typeName))
    const chosenAddrmaps = topAddrmaps.length ? topAddrmaps : rootAddrmaps

    if (chosenAddrmaps.length === 1) {
      const top = chosenAddrmaps[0]
      const topEnv = applyParamOverrides(top.params, '', rootEnv, rootEnv)
      elaborateContainerBody(top, topEnv, rootScope, '', 0n, undefined, rootDefaults, rootOverrides, registers, true, 0)
    } else if (chosenAddrmaps.length > 1) {
      for (const top of chosenAddrmaps) {
        const name = top.typeName
        if (!name) throw new Error('Unsupported addrmap declaration: ' + top.tail)
        const topEnv = applyParamOverrides(top.params, '', rootEnv, rootEnv)
        const prefix = name + '.'
        elaborateContainerBody(top, topEnv, rootScope, prefix, 0n, prefix, rootDefaults, rootOverrides, registers, true, 0)
      }
    } else {
      const rootRegfiles = root.children.filter(c => c.kind === 'regfile' && !c.tail)
      const topRegfiles = rootRegfiles.filter(c => !c.typeName || !referenced.has(c.typeName))
      const chosen = topRegfiles.length ? topRegfiles : rootRegfiles
      for (const rf of chosen) {
        const name = rf.typeName
        if (!name) throw new Error('Unsupported regfile declaration: ' + rf.tail)
        const rfEnv = applyParamOverrides(rf.params, '', rootEnv, rootEnv)
        const prefix = name + '.'
        elaborateContainerBody(rf, rfEnv, rootScope, prefix, 0n, prefix, rootDefaults, rootOverrides, registers, true, 0)
      }
    }
  }

  if (!registers.length && visitedRegCount === 0 && (root.children.length || root.insts.length)) {
    throw new Error('No inline reg blocks found')
  }
  return registers
}

export function parse(input: string): Result {
  try {
    const text = input.replace(/^\uFEFF/, '')
    const warnings: Diagnostic[] = []
    const registers = /^[\s]*[\[{]/.test(text) ? fromJson(text, warnings) : fromRdl(text)
    return { registers, diagnostics: [...warnings, ...diagnose(registers)] }
  } catch (e) {
    return {
      registers: [],
      diagnostics: [{ register: '', fields: [], code: 'parse-error', message: e instanceof Error ? e.message : String(e) }]
    }
  }
}
