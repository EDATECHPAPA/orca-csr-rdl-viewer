import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { resolve as resolvePath } from 'node:path'

const require = createRequire(import.meta.url)

function loadTypeScript() {
  const toolDir = process.env.CI_TS_DIR
  if (toolDir) {
    return require(resolvePath(toolDir, 'node_modules/typescript'))
  }
  return require('typescript')
}

const ORCA_TESTING_SOURCE = `
import assert from 'node:assert/strict'
import { test, describe, beforeEach, afterEach } from 'node:test'

export { assert, test, describe, beforeEach, afterEach }

let activeHost = null

export function mockEditorHost(file) {
  if (activeHost) activeHost.dispose()
  let text = 'text' in file ? file.text : undefined
  let version = 1
  const edits = []
  const changeHandlers = new Set()
  const flushHandlers = new Set()

  const documentApi = {
    async get() {
      return { version, readOnly: false, content: { kind: 'text', text: text ?? '' } }
    },
    onDidChange(handler) {
      changeHandlers.add(handler)
      handler({ version, readOnly: false, content: { kind: 'text', text: text ?? '' } })
      return { dispose() { changeHandlers.delete(handler) } }
    },
    async applyEdit(edit) {
      edits.push(edit)
      if (edit.content.kind === 'text') text = edit.content.text
      return null
    },
    async session() {
      let currentValue = text ?? ''
      const replaceHandlers = new Set()
      const sub = documentApi.onDidChange((doc) => {
        const next = doc.content.kind === 'text' ? doc.content.text : ''
        if (next !== currentValue) {
          currentValue = next
          for (const h of replaceHandlers) h(next)
        }
      })
      return {
        get value() { return currentValue },
        readOnly: false,
        change(next) { currentValue = next },
        async flush() {},
        onReplace(handler) {
          replaceHandlers.add(handler)
          return { dispose() { replaceHandlers.delete(handler) } }
        },
        dispose() {
          sub.dispose()
          replaceHandlers.clear()
        }
      }
    }
  }

  const orcaApi = {
    document: documentApi,
    on(event, handler) {
      if (event === 'editor.flush') {
        flushHandlers.add(handler)
        return { dispose() { flushHandlers.delete(handler) } }
      }
      return { dispose() {} }
    }
  }

  globalThis.orca = orcaApi

  const host = {
    orca: orcaApi,
    get text() { return text },
    get version() { return version },
    edits,
    replace(next) {
      text = String(next)
      version++
      const doc = { version, readOnly: false, content: { kind: 'text', text } }
      for (const h of changeHandlers) h(doc)
    },
    async flush() {
      for (const h of flushHandlers) await h()
    },
    dispose() {
      changeHandlers.clear()
      flushHandlers.clear()
      if (globalThis.orca === orcaApi) delete globalThis.orca
      if (activeHost === host) activeHost = null
    }
  }
  activeHost = host
  return host
}
`

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'orca/testing') {
    return { url: 'orca-testing://virtual', shortCircuit: true }
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/i.test(specifier) && context.parentURL?.startsWith('file:')) {
    const parentPath = fileURLToPath(context.parentURL)
    const candidate = resolvePath(parentPath, '..', specifier + '.ts')
    if (existsSync(candidate)) {
      return { url: pathToFileURL(candidate).href, shortCircuit: true }
    }
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (url === 'orca-testing://virtual') {
    return { format: 'module', source: ORCA_TESTING_SOURCE, shortCircuit: true }
  }
  if (url.startsWith('file:') && url.endsWith('.ts')) {
    const ts = loadTypeScript()
    const source = readFileSync(fileURLToPath(url), 'utf8')
    const out = ts.transpileModule(source, {
      fileName: fileURLToPath(url),
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        sourceMap: false
      }
    })
    return { format: 'module', source: out.outputText, shortCircuit: true }
  }
  return nextLoad(url, context)
}
