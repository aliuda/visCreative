import type { CloudTeam } from '@vis/protocol'
import { describe, expect, it } from 'vitest'
import { transferTeams } from './cloud-transfer-entry'

describe('transferTeams (W4 §6.3)', () => {
  it('offers every writable team, an empty one included, and none the account may not create projects in', () => {
    const teams: CloudTeam[] = [
      { id: 'personal', name: 'Personal', role: 'owner', writable: true },
      { id: 'studio', name: 'Studio', role: 'viewer', writable: false },
      { id: 'fresh', name: 'Fresh team', role: 'admin', writable: true, storage: { usedBytes: 0, limitBytes: 1000 } },
    ]
    expect(transferTeams(teams).map(team => team.id)).toEqual(['personal', 'fresh'])
    expect(transferTeams(undefined)).toEqual([])
  })

  it('shows storage only with both figures, counts reservations as used and keeps a zero limit', () => {
    const team = (storage: CloudTeam['storage']): CloudTeam => ({ id: 't', name: 'T', role: 'owner', writable: true, ...(storage ? { storage } : {}) })
    expect(transferTeams([team({ usedBytes: null, limitBytes: 10 })])[0]).toEqual({ id: 't', name: 'T' })
    expect(transferTeams([team({ usedBytes: 5, limitBytes: null })])[0]).toEqual({ id: 't', name: 'T' })
    expect(transferTeams([team({ usedBytes: 5, reservedBytes: 3, limitBytes: 100 })])[0]!.storage).toEqual({ usedBytes: 8, limitBytes: 100 })
    expect(transferTeams([team({ usedBytes: 0, reservedBytes: null, limitBytes: 0 })])[0]!.storage).toEqual({ usedBytes: 0, limitBytes: 0 })
  })
})
