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
    failLegacyQueued: vi.fn(async () => 0),
    failQueued: vi.fn(async () => { const n = queued.length; queued.length = 0; return n }),
  }
}

describe('createSyncQueue', () => {
  it('stop() makes shouldStop() true for the job in flight', async () => {
    const repo = fakeRepo([{ id: 'a' }])
    let seen
    let release
    const runJob = (run, ctl) =>
      new Promise((resolve) => {
        seen = ctl.shouldStop
        release = resolve
      })
    const q = createSyncQueue({ repo, runJob, log: silent })
    q.kick()
    await tick()
    expect(seen()).toBe(false)
    q.stop()
    expect(seen()).toBe(true)
    release()
    await tick()
  })

  it('a failed login fails the other queued runs and stops; a later kick runs new work', async () => {
    const repo = fakeRepo([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    const runJob = vi.fn(async () => ({ loginFailed: true }))
    const q = createSyncQueue({ repo, runJob, log: silent })
    q.kick()
    await tick()
    expect(runJob).toHaveBeenCalledTimes(1)
    expect(repo.failQueued).toHaveBeenCalledWith('Not started — Synnefo login failed')
    expect(repo.queued).toHaveLength(0)
    runJob.mockImplementation(async () => ({}))
    repo.queued.push({ id: 'd' })
    q.kick()
    await tick()
    expect(runJob).toHaveBeenCalledTimes(2)
    expect(runJob.mock.calls[1][0].id).toBe('d')
  })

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
    expect(repo.failLegacyQueued).toHaveBeenCalled()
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

  it('kick before recoverOnBoot resolves waits: failRunning precedes the first job', async () => {
    const repo = fakeRepo([{ id: 'a' }])
    const order = []
    let finish
    repo.failRunning = vi.fn(() => new Promise((r) => { finish = () => { order.push('recovered'); r(1) } }))
    const q = createSyncQueue({ repo, runJob: async () => { order.push('job') }, log: silent })
    q.recoverOnBoot()
    q.kick()
    await tick()
    expect(order).toEqual([])
    finish()
    await tick()
    expect(order).toEqual(['recovered', 'job'])
  })

  it('a kick during the final empty check is not lost', async () => {
    const queued = []
    let q
    let calls = 0
    const repo = {
      nextQueued: vi.fn(async () => {
        calls++
        if (calls === 1) {
          queued.push({ id: 'late' })
          q.kick() // arrives while this check is in flight, which then answers "none"
          return null
        }
        return queued.shift() ?? null
      }),
      updateRun: vi.fn(),
      failRunning: vi.fn(),
    }
    const ran = []
    q = createSyncQueue({ repo, runJob: async (r) => { ran.push(r.id) }, log: silent })
    q.kick()
    await new Promise((r) => setTimeout(r, 30))
    expect(ran).toEqual(['late'])
  })

  it('a throwing nextQueued ends the drain and a later kick works', async () => {
    let fail = true
    const repo = {
      nextQueued: vi.fn(async () => { if (fail) throw new Error('db'); return null }),
      updateRun: vi.fn(),
      failRunning: vi.fn(),
    }
    const q = createSyncQueue({ repo, runJob: async () => {}, log: silent })
    q.kick()
    await tick()
    fail = false
    q.kick()
    await tick()
    expect(repo.nextQueued).toHaveBeenCalledTimes(2)
  })
})
