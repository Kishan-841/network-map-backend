import { describe, it, expect, vi } from 'vitest'
import { createSyncQueue } from '../src/modules/customer-sync/customer-sync.queue.js'

const tick = () => new Promise((r) => setTimeout(r, 5))
const silent = { error: () => {} }

function fakeRepo(runs) {
  const queued = [...runs]
  return {
    queued,
    nextQueued: vi.fn(async () => queued.shift() ?? null),
    updateRun: vi.fn(async () => ({})),
    failRunning: vi.fn(async () => 2),
  }
}

describe('createSyncQueue', () => {
  it('runs one at a time', async () => {
    const repo = fakeRepo([{ id: 'a' }, { id: 'b' }])
    const started = []
    const releases = {}
    const runJob = (run) =>
      new Promise((resolve) => {
        started.push(run.id)
        releases[run.id] = resolve
      })
    const q = createSyncQueue({ repo, runJob, log: silent })
    q.kick()
    await tick()
    expect(started).toEqual(['a'])
    releases.a()
    await tick()
    expect(started).toEqual(['a', 'b'])
    releases.b()
    await tick()
  })

  it('kick while draining does not start a second loop', async () => {
    const repo = fakeRepo([{ id: 'a' }, { id: 'b' }])
    let active = 0
    let max = 0
    const runJob = async () => {
      active++
      max = Math.max(max, active)
      await tick()
      active--
    }
    const q = createSyncQueue({ repo, runJob, log: silent })
    q.kick()
    q.kick()
    await tick()
    q.kick()
    await new Promise((r) => setTimeout(r, 40))
    expect(max).toBe(1)
    expect(repo.queued).toHaveLength(0)
  })

  it('recoverOnBoot calls failRunning', async () => {
    const repo = fakeRepo([])
    const q = createSyncQueue({ repo, runJob: async () => {}, log: silent })
    expect(await q.recoverOnBoot()).toBe(2)
    expect(repo.failRunning).toHaveBeenCalledWith('Server restarted')
  })

  it('a throwing job marks FAILED and the next runs', async () => {
    const repo = fakeRepo([{ id: 'a' }, { id: 'b' }])
    const ran = []
    const runJob = async (run) => {
      ran.push(run.id)
      if (run.id === 'a') throw new Error('boom')
    }
    const q = createSyncQueue({ repo, runJob, log: silent })
    q.kick()
    await new Promise((r) => setTimeout(r, 30))
    expect(ran).toEqual(['a', 'b'])
    expect(repo.updateRun).toHaveBeenCalledWith('a', expect.objectContaining({ status: 'FAILED', error: 'Unexpected error' }))
  })
})
