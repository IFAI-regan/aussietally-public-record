// Standalone, offline archive check. Run with Node 20+ inside an archive clone.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readCheckpoint, validateSnapshot } from './publish.mjs'

export async function verifyHistory(directory, savedHash) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  let next = manifest.checkpoint?.sha256
  if (!next) throw new Error('No checkpoint published')
  const visited = new Set()
  const seen = new Map()
  while (next) {
    if (visited.has(next)) throw new Error('Repeated checkpoint')
    const batch = await readCheckpoint(directory, next)
    if (!visited.size && JSON.stringify(batch.snapshots) !== JSON.stringify(manifest.snapshots))
      throw new Error('Manifest disagrees with checkpoint')
    visited.add(next)
    const issues = new Set()
    for (const row of batch.snapshots) {
      if (issues.has(row.issue_id)) throw new Error('Repeated issue')
      issues.add(row.issue_id)
      if (
        !/^[a-f0-9-]{36}$/i.test(row.issue_id) ||
        !/^[a-f0-9-]{36}$/i.test(row.id) ||
        row.path !== 'snapshots/' + row.issue_id + '/' + row.id + '.json'
      )
        throw new Error('Invalid snapshot path')
      if (seen.has(row.path) && seen.get(row.path) !== row.sha256)
        throw new Error('Changed fingerprint')
      if (seen.has(row.path)) continue
      const payload = await readFile(join(directory, row.path), 'utf8')
      validateSnapshot({ ...row, payload }, row.issue_id)
      seen.set(row.path, row.sha256)
    }
    next = batch.previous
  }
  const head = manifest.checkpoint
  const prior = manifest.previous_confirmed
  if (prior && (prior.status !== 'anchored' || prior.sha256 === head.sha256 || !visited.has(prior.sha256)))
    throw new Error('Previous confirmation is outside release history')
  for (const checkpoint of [head, prior]) {
    if (!checkpoint || checkpoint.status === 'pending') continue
    if (checkpoint.status !== 'anchored' || !Number.isSafeInteger(checkpoint.block_height) || checkpoint.block_height < 1)
      throw new Error('Invalid timestamp metadata')
    const proof = await readFile(join(directory, 'checkpoints', checkpoint.sha256 + '.json.ots'))
    if (!proof.length || createHash('sha256').update(proof).digest('hex') !== checkpoint.proof_sha256)
      throw new Error('Timestamp proof checksum mismatch')
  }
  if (savedHash && !visited.has(savedHash)) throw new Error('Saved checkpoint missing from history')
  return { batches: visited.size, results: seen.size }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { batches, results } = await verifyHistory('.', process.argv[2])
  console.log(
    'Checked ' +
      results +
      ' result files in ' +
      batches +
      ' linked releases. Verify timestamps separately with ots verify.',
  )
}
