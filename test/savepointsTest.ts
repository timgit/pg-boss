import { expect } from 'vitest'
import { applySavepoints, type SavepointLedger } from '../src/savepoints.ts'

function newLedger (): SavepointLedger {
  return { settled: new Set<string>(), savepoints: [] }
}

describe('savepoints', function () {
  it('restores settled ids on ROLLBACK TO SAVEPOINT and keeps the savepoint active', function () {
    const ledger = newLedger()
    ledger.settled.add('a')

    applySavepoints('SAVEPOINT sp', ledger)
    ledger.settled.add('b')
    applySavepoints('ROLLBACK TO SAVEPOINT sp', ledger)
    expect([...ledger.settled]).toEqual(['a'])

    // A second rollback to the same savepoint still restores the original snapshot.
    ledger.settled.add('c')
    applySavepoints('ROLLBACK TO sp', ledger)
    expect([...ledger.settled]).toEqual(['a'])
  })

  it('handles RELEASE SAVEPOINT, nested savepoints, and WORK/TRANSACTION syntax', function () {
    const ledger = newLedger()
    applySavepoints('SAVEPOINT outer_sp', ledger)
    ledger.settled.add('j1')

    applySavepoints('SAVEPOINT inner_sp', ledger)
    ledger.settled.add('j2')

    applySavepoints('RELEASE inner_sp', ledger)
    expect([...ledger.settled].sort()).toEqual(['j1', 'j2'])

    applySavepoints('ROLLBACK WORK TO SAVEPOINT outer_sp', ledger)
    expect([...ledger.settled]).toEqual([])

    ledger.settled.add('j3')
    applySavepoints('SAVEPOINT s2; RELEASE SAVEPOINT outer_sp', ledger)
    expect([...ledger.settled]).toEqual(['j3'])
    expect(ledger.savepoints).toEqual([])
  })

  it('folds unquoted names to lowercase and preserves case and escapes for quoted names', function () {
    const ledger = newLedger()
    applySavepoints('SAVEPOINT MySp', ledger)
    ledger.settled.add('j1')

    applySavepoints('SAVEPOINT "MySp"', ledger)
    ledger.settled.add('j2')

    applySavepoints('SAVEPOINT "a""b"', ledger)
    ledger.settled.add('j3')

    // Rolls back only "a""b", leaving j1 and j2.
    applySavepoints('ROLLBACK TO "a""b"', ledger)
    expect([...ledger.settled].sort()).toEqual(['j1', 'j2'])

    // Rolls back only "MySp", leaving j1.
    applySavepoints('ROLLBACK TRANSACTION TO "MySp"', ledger)
    expect([...ledger.settled]).toEqual(['j1'])

    // Unquoted mysp matches MySp.
    applySavepoints('ROLLBACK TO mysp', ledger)
    expect([...ledger.settled]).toEqual([])
  })

  it('targets the innermost shadowed savepoint name', function () {
    const ledger = newLedger()
    applySavepoints('SAVEPOINT sp', ledger)
    ledger.settled.add('j1')

    applySavepoints('SAVEPOINT sp', ledger)
    ledger.settled.add('j2')

    applySavepoints('ROLLBACK TO sp', ledger)
    expect([...ledger.settled]).toEqual(['j1'])

    applySavepoints('RELEASE sp', ledger)
    applySavepoints('ROLLBACK TO sp', ledger)
    expect([...ledger.settled]).toEqual([])
  })

  it('ignores savepoint keywords inside strings, escape strings, dollar quotes, comments, and quoted verbs', function () {
    const ledger = newLedger()
    applySavepoints('SAVEPOINT sp', ledger)
    ledger.settled.add('j1')

    const benign = [
      'SELECT 1',
      ';; INSERT INTO ledger VALUES (\'ROLLBACK TO SAVEPOINT sp\');',
      'INSERT INTO ledger VALUES (\'it\'\'s; ROLLBACK TO sp\')',
      'INSERT INTO ledger VALUES (E\'it\'\'s; a\\\' ; ROLLBACK TO sp\')',
      'SELECT $$ ; ROLLBACK TO SAVEPOINT sp ; $$',
      'SELECT $tag1$ ; ROLLBACK TO SAVEPOINT sp ; $tag1$',
      'SELECT $$ unterminated ROLLBACK TO SAVEPOINT sp',
      'SELECT $1; RELEASE something extra',
      'SELECT $not_closed ROLLBACK TO SAVEPOINT sp',
      '-- ROLLBACK TO SAVEPOINT sp\nSELECT 1',
      '/* outer /* nested */ ROLLBACK TO SAVEPOINT sp */ SELECT 1',
      'SELECT 1; "rollback" to sp',
      'ROLLBACK',
      'ROLLBACK WORK',
      'ROLLBACK TO SAVEPOINT sp extra'
    ]
    for (const sql of benign) {
      applySavepoints(sql, ledger)
    }

    expect([...ledger.settled]).toEqual(['j1'])
  })

  it('parses savepoint statements split by comments and semicolons', function () {
    const ledger = newLedger()
    applySavepoints('SELECT 1; SAVEPOINT/*c*/sp; SELECT 2', ledger)
    ledger.settled.add('j1')
    applySavepoints('ROLLBACK/*a*/TO/*b*/SAVEPOINT/*c*/sp', ledger)
    expect([...ledger.settled]).toEqual([])
  })

  it('ignores rollback or release of an unknown savepoint name', function () {
    const ledger = newLedger()
    ledger.settled.add('j1')
    applySavepoints('ROLLBACK TO missing', ledger)
    applySavepoints('RELEASE missing', ledger)
    expect([...ledger.settled]).toEqual(['j1'])
  })

  it('property: matches a reference subtransaction stack across 500 randomized sequences', function () {
    const makeRng = (seed: number) => () => {
      seed = (seed + 0x6D2B79F5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    const names = ['sp1', 'SP1', '"Sp1"', 'sp2', '"a""b"']
    const canon = (n: string) => n.startsWith('"') ? n.slice(1, -1).replaceAll('""', '"') : n.toLowerCase()

    for (let seed = 1; seed <= 500; seed++) {
      const rand = makeRng(seed)
      const ledger = newLedger()
      const refStack: { name: string, settled: string[] }[] = []
      let refSettled = new Set<string>()
      let jobSeq = 0

      for (let step = 0; step < 30; step++) {
        const op = rand()
        if (op < 0.30) {
          const id = `job-${jobSeq++}`
          ledger.settled.add(id)
          refSettled.add(id)
        } else if (op < 0.55) {
          const raw = names[Math.floor(rand() * names.length)]
          applySavepoints(`SAVEPOINT ${raw}`, ledger)
          refStack.push({ name: canon(raw), settled: [...refSettled] })
        } else if (op < 0.78 && refStack.length > 0) {
          const raw = names[Math.floor(rand() * names.length)]
          const target = canon(raw)
          const idx = refStack.findLastIndex(e => e.name === target)
          const kw = rand() < 0.5 ? 'SAVEPOINT ' : ''
          const work = rand() < 0.33 ? 'WORK ' : rand() < 0.5 ? 'TRANSACTION ' : ''
          applySavepoints(`ROLLBACK ${work}TO ${kw}${raw}`, ledger)
          if (idx !== -1) {
            refSettled = new Set(refStack[idx].settled)
            refStack.length = idx + 1
          }
        } else if (refStack.length > 0) {
          const raw = names[Math.floor(rand() * names.length)]
          const target = canon(raw)
          const idx = refStack.findLastIndex(e => e.name === target)
          const kw = rand() < 0.5 ? 'SAVEPOINT ' : ''
          applySavepoints(`RELEASE ${kw}${raw}`, ledger)
          if (idx !== -1) refStack.length = idx
        } else {
          applySavepoints('INSERT INTO t VALUES (\'ROLLBACK TO SAVEPOINT sp1\')', ledger)
        }

        expect([...ledger.settled].sort(), `seed=${seed} step=${step} settled mismatch`).toEqual([...refSettled].sort())
        expect(ledger.savepoints.length, `seed=${seed} step=${step} stack depth mismatch`).toBe(refStack.length)
      }
    }
  })
})
