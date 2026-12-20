import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Already-public rehearsal questions from the last pre-launch manifest.
// Never timestamp them, even if their snapshots are regenerated after migration.
const rehearsalIssues = new Set([
  '3951ca61-ee58-4dd9-a39a-33f8348cc27f',
  '86fc63ab-dea8-4add-b985-6cade89491c0',
  'b20d564e-1a9e-489f-a324-197c185a4629',
])
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex')
function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error('Unexpected public data fields')
}
function counts(value, minimum = 0) {
  for (const field of ['yes', 'no', 'total']) if (!Number.isSafeInteger(value[field]) || value[field] < 0) throw new Error('Invalid counts')
  if (value.total < minimum || value.yes + value.no !== value.total) throw new Error('Inconsistent or withheld counts')
}
function answerCounts(value, ids, minimum = 0) {
  exactKeys(value.option_counts, ids)
  const values = Object.values(value.option_counts)
  if (!Number.isSafeInteger(value.total) || value.total < minimum ||
      values.some(n => !Number.isSafeInteger(n) || n < 0) ||
      values.reduce((a,b) => a+b,0) !== value.total) throw new Error('Inconsistent or withheld counts')
}
export function validateSnapshot(record, issueId) {
  if (!uuid.test(record.id) || record.issue_id !== issueId || !uuid.test(issueId) || !Number.isFinite(Date.parse(record.created_at))) throw new Error('Invalid snapshot identity')
  if (typeof record.payload !== 'string' || Buffer.byteLength(record.payload) > 500_000 || hash(record.payload) !== record.sha256) throw new Error('Snapshot checksum mismatch')
  const payload = JSON.parse(record.payload)
  const checked = payload.schema_version === 5
  if (checked && payload.accounts_match !== true) throw new Error('Verified account reconciliation failed')
  const choice = payload.schema_version === 4 || (checked && Object.hasOwn(payload,'options'))
  const fields = choice ? ['option_counts'] : ['yes','no']
  exactKeys(payload, [...(checked ? ['accounts_match'] : []),'schema_version','issue_id','question','is_demo','as_of','close_date','total',...fields,...(choice ? ['options'] : []),'tally_matches','groups','suppressed_dimensions'])
  if ((!checked && !choice && payload.schema_version !== 3) || payload.issue_id !== issueId || payload.is_demo !== false || payload.tally_matches !== true || typeof payload.question !== 'string' || !Number.isFinite(Date.parse(payload.as_of))) throw new Error('Snapshot is not verified public result data')
  const ids = []
  if (choice) {
    if (!Array.isArray(payload.options) || payload.options.length < 2) throw new Error('Invalid options')
    for (const option of payload.options) {
      exactKeys(option,['id','label',...['color','portrait'].filter(key => Object.hasOwn(option,key))])
      if (typeof option.id !== 'string' || !/^[a-z0-9_-]{1,50}$/.test(option.id) || ids.includes(option.id)
          || typeof option.label !== 'string' || !option.label.trim() || option.label.length > 120
          || (option.color !== undefined && !/^#[a-f0-9]{6}$/i.test(option.color))
          || (option.portrait !== undefined && option.portrait !== option.id)) throw new Error('Invalid option')
      ids.push(option.id)
    }
    answerCounts(payload,ids)
  } else counts(payload)
  if (!Array.isArray(payload.groups) || !Array.isArray(payload.suppressed_dimensions)) throw new Error('Invalid groups')
  const dimensions = ['state','city','age','sex']
  const used = new Set()
  const totals = {}
  const national = choice ? payload.option_counts : {yes:payload.yes,no:payload.no}
  for (const group of payload.groups) {
    exactKeys(group, ['dimension','label','total',...fields])
    if (!dimensions.includes(group.dimension) || typeof group.label !== 'string') throw new Error('Invalid group')
    if (choice) answerCounts(group,ids,50)
    else counts(group, 50)
    const key = JSON.stringify([group.dimension,group.label])
    if (used.has(key)) throw new Error('Duplicate published group')
    used.add(key)
    for (const id of Object.keys(national)) {
      const field = group.dimension + ':' + id
      totals[field] = (totals[field] ?? 0) + (choice ? group.option_counts[id] : group[id])
      if (totals[field] > national[id]) throw new Error('Group totals exceed national count')
    }
  }
  if (payload.suppressed_dimensions.some(d => !dimensions.includes(d))) throw new Error('Invalid withheld dimension')
  return payload
}
export async function saveExact(path, bytes) {
  try {
    if (await readFile(path, 'utf8') !== bytes) throw new Error('Refusing to overwrite a historical record')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await writeFile(path, bytes, { flag: 'wx' })
  }
}
export async function readCheckpoint(directory, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid checkpoint reference')
  const bytes = await readFile(join(directory,'checkpoints',digest+'.json'))
  if (hash(bytes) !== digest) throw new Error('Checkpoint checksum mismatch')
  const data = JSON.parse(bytes)
  if(data.version !== 1 || !Array.isArray(data.snapshots) ||
     !(data.previous === null || /^[a-f0-9]{64}$/.test(data.previous))) throw new Error('Invalid checkpoint')
  return data
}

export async function publish({ url, key, directory = '.', excluded = [] }) {
  const base = new URL(url)
  if (base.protocol !== 'https:' || !base.hostname.endsWith('.supabase.co') || base.username || base.password) throw new Error('Expected a Supabase HTTPS project URL')
  const get = async path => {
    const response = await fetch(new URL(`/rest/v1/${path}`, base), { headers: { apikey: key }, redirect: 'error', signal: AbortSignal.timeout(20000) })
    if (!response.ok) throw new Error(`Public data request failed (${response.status})`)
    const text = await response.text()
    if (Buffer.byteLength(text) > 5_000_000) throw new Error('Public response too large')
    const data = JSON.parse(text)
    if (!Array.isArray(data)) throw new Error('Expected public data array')
    return data
  }
  let prior
  try { prior = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const blocked = new Set(rehearsalIssues)
  for (const value of excluded) {
    const id = value.trim().toLowerCase()
    if (!id) continue
    if (!uuid.test(id)) throw new Error('Invalid excluded issue ID')
    blocked.add(id)
  }
  let eligible = 0
  const snapshots = []
  for (let offset = 0; ; offset += 100) {
    const issues = await get(`public_issues?select=id,slug,is_dummy&is_dummy=eq.false&order=id&limit=100&offset=${offset}`)
    for (const issue of issues) {
      if (!uuid.test(issue.id) || issue.is_dummy !== false) throw new Error('Invalid public issue')
      // Launch fixtures are never presented as real public opinion.
      if (issue.slug === 'launch-vote-test' || blocked.has(issue.id.toLowerCase())) continue
      eligible++
      const rows = await get(`result_snapshots?select=id,issue_id,created_at,payload,sha256&issue_id=eq.${issue.id}&order=created_at.desc&limit=1`)
      if (!rows.length) continue
      const record = rows[0]
      validateSnapshot(record, issue.id)
      const folder = join(directory, 'snapshots', issue.id)
      await mkdir(folder, { recursive: true })
      await saveExact(join(folder, `${record.id}.json`), record.payload)
      await saveExact(join(folder, `${record.id}.sha256`), `${record.sha256}  ${record.id}.json\n`)
      snapshots.push({ id: record.id, issue_id: issue.id, sha256: record.sha256, created_at: record.created_at, path: `snapshots/${issue.id}/${record.id}.json` })
    }
    if (issues.length < 100) break
  }
  if (snapshots.length > 1000) throw new Error('Manifest capacity needs review')
  // Timestamp a fixed batch of exact snapshot hashes, never the mutable manifest.
  // An upgrade to a pending proof must not change the bytes it timestamps.
  const previous = prior?.checkpoint?.sha256 ?? null
  if (previous) {
    const last = await readCheckpoint(directory, previous)
    if (JSON.stringify(last.snapshots) !== JSON.stringify(prior.snapshots)) throw new Error('Previous manifest changed')
    if (JSON.stringify(snapshots) === JSON.stringify(last.snapshots)) return snapshots.length
  }
  if (!snapshots.length) {
    if (previous) throw new Error('Empty archive would replace published results')
    if (eligible) throw new Error('No snapshot available for the first public release')
    // Before launch keep any unlinked manifest untouched. No empty checkpoint.
    return 0
  }
  const published_at = new Date().toISOString()
  const content = JSON.stringify({ version:1, published_at, previous, snapshots }) + '\n'
  const sha256 = hash(content)
  await mkdir(join(directory,'checkpoints'), {recursive:true})
  await saveExact(join(directory,'checkpoints',sha256+'.json'),content)
  const checkpoint = { sha256, status:'pending' }
  // A pending release does not erase the last verified timestamp. Readers
  // must walk the immutable previous links before using this reference.
  const previous_confirmed = prior?.checkpoint?.status === 'anchored'
    ? prior.checkpoint : prior?.previous_confirmed
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({
    published_at, checkpoint, previous_confirmed, snapshots,
  }, null, 2) + '\n')
  return snapshots.length
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { SUPABASE_URL, SUPABASE_PUBLIC_KEY, SNAPSHOT_EXCLUDED_ISSUES = '' } = process.env
  if (!SUPABASE_URL || !SUPABASE_PUBLIC_KEY) throw new Error('Read-only public connection settings are required')
  const count = await publish({ url: SUPABASE_URL, key: SUPABASE_PUBLIC_KEY, excluded: SNAPSHOT_EXCLUDED_ISSUES.split(',').filter(Boolean) })
  console.log(count ? `Prepared ${count} public snapshot records` : 'Waiting for the first eligible public question. No release created.')
}
