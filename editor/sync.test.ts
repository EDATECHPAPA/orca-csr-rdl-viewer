import { assert, mockEditorHost, test } from 'orca/testing'
import { start } from './sync'
import { parse } from './parser'
test('loads and refreshes an outside document without edits', async () => {
 const host = mockEditorHost({text:'{"registers":[]}'}); const doc = await start(); let latest = doc.value
 doc.onReplace(value => { latest = value }); host.replace('{"registers":[{"name":"R","fields":[]}]}'); await host.flush()
 assert.equal(parse(latest).registers[0].name,'R'); assert.equal(host.edits.length,0); doc.dispose(); host.dispose()
})
test('disposes the session and does not emit edits after repeated replacements', async () => {
 const host = mockEditorHost({text:'initial'}); const doc = await start(); const received: string[] = []
 doc.onReplace(value => received.push(value)); host.replace('first'); await host.flush(); host.replace('second'); await host.flush()
 assert.deepEqual(received,['first','second']); assert.equal(host.edits.length,0); doc.dispose(); host.dispose()
})
