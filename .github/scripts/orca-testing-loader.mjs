import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

register(pathToFileURL(resolve(import.meta.dirname, './orca-testing-hooks.mjs')).href)
