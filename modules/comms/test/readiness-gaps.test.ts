/** Readiness gaps: an acked FYI note no longer blocks; every repo an open thread delivers into is checked. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { busGaps, repoGaps, repoRoots } from '../server/readiness.js'
import { cleanRepo, fresh, rig } from './modesRig.js'

test('a read FYI message blocks readiness until it is acked; ack sends nothing', async () => {
  const r = await rig()
  await r.pm.send('pm1', 'crew1', 'all adopted')
  await r.pm.send('pm1', 'crew1', 'registered in the list')
  const [acked, left] = await r.comms.inbox('crew1')
  r.comms.markSeen('crew1', [acked!.id, left!.id])

  const before = await busGaps(r.comms, r.local, 'crew1', [], Date.now())
  assert.equal(before.length, 2)

  assert.equal(await r.comms.ack('crew1', acked!.id), true)
  const after = await busGaps(r.comms, r.local, 'crew1', [], Date.now())
  assert.deepEqual(after, [`message ${left!.id} from pm/pm1: read, not replied to (cortex-role ack <id> if it needs no reply)`])
  assert.deepEqual(await r.pm.inbox('pm1', { includeSeen: true }), [], 'ack sends nothing')
  assert.equal(await r.comms.ack('crew1', 'no-such-id'), false)
})

test('repoGaps checks the cwd repo and each repo holding an open thread deliverable, once each', () => {
  const here = cleanRepo()
  const other = cleanRepo()
  fs.writeFileSync(path.join(other.work, 'b.txt'), 'b\n')
  other.run('add', 'b.txt')
  other.run('commit', '-m', 'b')

  const threads = [
    fresh('work', { deliverables: [path.join(other.work, 'b.txt'), path.join(here.work, 'a.txt'), '/nonexistent-dir/x.md'] }),
    fresh('closed', { status: 'done', deliverables: ['/elsewhere/ignored.md'] }),
  ]
  const real = (p: string) => fs.realpathSync(p)
  assert.deepEqual(repoRoots(here.work, threads).map(real), [real(here.work), real(other.work)])
  const gaps = repoGaps(here.work, threads)
  assert.deepEqual(gaps, [`repo ${real(other.work)}: 1 commit(s) not pushed to origin/main`])
  assert.deepEqual(repoGaps(here.work), [], 'without the thread, only the clean cwd repo is checked')
})
