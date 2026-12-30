import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = process.cwd()
const manifestPath = resolve(root, 'orca-plugin.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

assert.equal(manifest.manifestVersion, 2, 'manifestVersion must be 2')
assert.equal(typeof manifest.id, 'string')
assert.ok(!manifest.id.startsWith('orca-'), 'manifest id must not start with orca-')
assert.equal(manifest.execution, 'sandboxed-ui')
assert.equal('fileTypes' in manifest, false, 'fileTypes is not a valid orca-plugin.json key')
assert.equal('editorFileTypes' in manifest, false, 'editorFileTypes is not a valid orca-plugin.json key')

const editors = manifest.contributes?.customEditors
assert.ok(Array.isArray(editors) && editors.length >= 1, 'contributes.customEditors must be non-empty')
const editor = editors[0]
assert.ok(Array.isArray(editor.extensions), 'customEditors[0].extensions must be an array')
assert.ok(editor.extensions.includes('.rdl'), 'must register .rdl')
assert.ok(editor.extensions.includes('.csr.json'), 'must register .csr.json')
assert.ok(Array.isArray(editor.filenames) && editor.filenames.includes('csr.json'), 'must register csr.json filename')
assert.equal(editor.priority, 'default', 'customEditors[0].priority should be default')
assert.ok(existsSync(resolve(root, editor.entry)), `editor entry must exist: ${editor.entry}`)

console.log('Manifest validation OK:', manifest.id, manifest.version)

// Create minimal .orca/types shim for strict TypeScript checking in CI when Orca CLI is unavailable.
const typesRoot = resolve(root, '.orca/types')
if (!existsSync(resolve(typesRoot, 'tsconfig.json'))) {
  mkdirSync(resolve(typesRoot, 'orca-testing'), { recursive: true })
  mkdirSync(resolve(typesRoot, 'orca-frame'), { recursive: true })
  writeFileSync(
    resolve(typesRoot, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          allowImportingTsExtensions: true,
          isolatedModules: true,
          lib: ['ES2022', 'DOM'],
          typeRoots: ['.'],
          types: ['orca-frame', 'orca-testing']
        }
      },
      null,
      2
    )
  )
  writeFileSync(
    resolve(typesRoot, 'orca-frame/index.d.ts'),
    `export {}
declare global {
  interface OrcaDisposable { dispose(): void }
  interface OrcaEditorSession<T> {
    readonly value: T
    readonly readOnly: boolean
    change(next: T): void
    flush(): Promise<void>
    onReplace(handler: (value: T) => void): OrcaDisposable
    dispose(): void
  }
  var orca: {
    readonly document?: {
      session<T = string>(): Promise<OrcaEditorSession<T>>
    }
  }
}
`
  )
  writeFileSync(
    resolve(typesRoot, 'orca-testing/index.d.ts'),
    `declare module 'orca/testing' {
  export function test(name: string, fn: () => unknown): Promise<void>
  export function describe(name: string, fn: () => unknown): Promise<void>
  export function beforeEach(fn: () => unknown): void
  export function afterEach(fn: () => unknown): void
  export const assert: {
    (value: unknown, message?: string): asserts value
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notDeepEqual(actual: unknown, expected: unknown, message?: string): void
    match(value: string, pattern: RegExp, message?: string): void
    throws(fn: () => unknown, expected?: RegExp | Error | ((error: unknown) => boolean)): void
    rejects(promise: Promise<unknown> | (() => Promise<unknown>), expected?: RegExp | Error | ((error: unknown) => boolean)): Promise<void>
    fail(message?: string): never
  }
  export type MockEditorHost = {
    readonly text: string | undefined
    readonly version: number
    readonly edits: readonly unknown[]
    replace(next: string): void
    flush(): Promise<void>
    dispose(): void
  }
  export function mockEditorHost(file: { text: string }): MockEditorHost
}
`
  )
  console.log('Generated CI .orca/types shim for tsc')
}
