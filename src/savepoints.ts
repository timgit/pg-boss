export interface SavepointSnapshot {
  name: string
  settled: Set<string>
}

export interface SavepointLedger {
  settled: Set<string>
  savepoints: SavepointSnapshot[]
}

interface SqlToken {
  value: string
  quoted: boolean
}

// Fast rejection path so ordinary queries skip the lexer with zero allocations.
const SAVEPOINT_HINT = /savepoint|release|rollback/i

function isIdentStart (code: number): boolean {
  return (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 128
}

function isIdentPart (code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57) || code === 36
}

// PostgreSQL dollar-quote tags exclude '$' so the closing delimiter ends the tag.
function isDollarTagPart (code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57)
}

function matchDollarTag (sql: string, start: number): string | null {
  if (sql[start] !== '$') return null
  if (sql[start + 1] === '$') return '$$'

  let i = start + 1
  if (i >= sql.length || !isIdentStart(sql.charCodeAt(i))) return null
  i++
  while (i < sql.length && isDollarTagPart(sql.charCodeAt(i))) i++
  if (sql[i] !== '$') return null
  return sql.slice(start, i + 1)
}

function tokenizeStatements (sql: string): SqlToken[][] {
  const statements: SqlToken[][] = []
  let current: SqlToken[] = []
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]

    // Whitespace
    if (ch <= ' ') {
      i++
      continue
    }

    // Line comment
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < len && sql[i] !== '\n') i++
      continue
    }

    // Nested block comment (PostgreSQL allows nesting)
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
        } else {
          i++
        }
      }
      continue
    }

    // Statement terminator
    if (ch === ';') {
      if (current.length > 0) {
        statements.push(current)
        current = []
      }
      i++
      continue
    }

    // Escape string literal E'...'
    if ((ch === 'e' || ch === 'E') && sql[i + 1] === '\'') {
      i += 2
      while (i < len) {
        if (sql[i] === '\\') {
          i += 2
        } else if (sql[i] === '\'') {
          if (sql[i + 1] === '\'') {
            i += 2
          } else {
            i++
            break
          }
        } else {
          i++
        }
      }
      continue
    }

    // Standard single-quoted string literal '...'
    if (ch === '\'') {
      i++
      while (i < len) {
        if (sql[i] === '\'') {
          if (sql[i + 1] === '\'') {
            i += 2
          } else {
            i++
            break
          }
        } else {
          i++
        }
      }
      continue
    }

    // Dollar-quoted string literal $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tag = matchDollarTag(sql, i)
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end === -1 ? len : end + tag.length
        continue
      }
    }

    // Double-quoted identifier (preserves case, unescapes "")
    if (ch === '"') {
      i++
      let value = ''
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            value += '"'
            i += 2
          } else {
            i++
            break
          }
        } else {
          value += sql[i]
          i++
        }
      }
      current.push({ value, quoted: true })
      continue
    }

    // Unquoted identifier or keyword (ASCII-lowercased to match PostgreSQL folding)
    if (isIdentStart(sql.charCodeAt(i))) {
      const start = i
      i++
      while (i < len && isIdentPart(sql.charCodeAt(i))) i++
      current.push({ value: sql.slice(start, i).toLowerCase(), quoted: false })
      continue
    }

    // Other punctuation or numbers cannot start a savepoint statement. Keep a marker so a
    // following keyword inside a larger expression does not look like the start of a statement.
    current.push({ value: ch, quoted: false })
    i++
  }

  if (current.length > 0) statements.push(current)
  return statements
}

function isKeyword (token: SqlToken | undefined, word: string): boolean {
  return token !== undefined && !token.quoted && token.value === word
}

function parseStatement (tokens: SqlToken[]): { type: 'savepoint' | 'release' | 'rollback', name: string } | null {
  if (tokens.length < 2) return null

  // SAVEPOINT <name>
  if (isKeyword(tokens[0], 'savepoint') && tokens.length === 2) {
    return { type: 'savepoint', name: tokens[1].value }
  }

  // RELEASE [SAVEPOINT] <name>
  if (isKeyword(tokens[0], 'release')) {
    if (tokens.length === 2) return { type: 'release', name: tokens[1].value }
    if (tokens.length === 3 && isKeyword(tokens[1], 'savepoint')) {
      return { type: 'release', name: tokens[2].value }
    }
    return null
  }

  // ROLLBACK [WORK | TRANSACTION] TO [SAVEPOINT] <name>
  if (isKeyword(tokens[0], 'rollback')) {
    let idx = 1
    if (isKeyword(tokens[idx], 'work') || isKeyword(tokens[idx], 'transaction')) idx++
    if (!isKeyword(tokens[idx], 'to')) return null
    idx++
    if (isKeyword(tokens[idx], 'savepoint')) idx++
    if (idx !== tokens.length - 1) return null
    return { type: 'rollback', name: tokens[idx].value }
  }

  return null
}

function findSavepoint (stack: SavepointSnapshot[], name: string): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].name === name) return i
  }
  return -1
}

/**
 * Updates a transactional handler's savepoint ledger after a SQL call succeeds.
 * Matches PostgreSQL rules: shadowed names target the innermost entry, RELEASE drops the entry
 * and inner entries without rolling back, and ROLLBACK TO restores the snapshot while keeping the
 * target savepoint active.
 */
export function applySavepoints (sql: string, ledger: SavepointLedger): void {
  if (!SAVEPOINT_HINT.test(sql)) return

  for (const tokens of tokenizeStatements(sql)) {
    const action = parseStatement(tokens)
    if (!action) continue

    if (action.type === 'savepoint') {
      ledger.savepoints.push({ name: action.name, settled: new Set(ledger.settled) })
    } else if (action.type === 'release') {
      const idx = findSavepoint(ledger.savepoints, action.name)
      if (idx !== -1) ledger.savepoints.length = idx
    } else {
      const idx = findSavepoint(ledger.savepoints, action.name)
      if (idx !== -1) {
        ledger.settled = new Set(ledger.savepoints[idx].settled)
        ledger.savepoints.length = idx + 1
      }
    }
  }
}
