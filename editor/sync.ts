export function start() {
  if (!orca.document) throw new Error('Editor document API is unavailable')
  return orca.document.session<string>()
}
