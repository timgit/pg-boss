import path from 'node:path'
import neostandard from 'neostandard'
import { defineConfig, includeIgnoreFile } from 'eslint/config'

// packages/dashboard/.gitignore ignores app/pro, the Pro overlay mounted from the Pro repository.
// Linting a checkout with the overlay mounted would report code this repository can't fix.
const ignores = includeIgnoreFile([
  path.join(import.meta.dirname, '.gitignore'),
  path.join(import.meta.dirname, 'packages/dashboard/.gitignore'),
], { gitignoreResolution: true })

const config = neostandard({
  ts: true,
  env: ['mocha'],
  noJsx: true,
})

// Ensure Postgres timestamp API calls in SQL statements go through
// ${schema}.job_now() so a test clock can redirect them (pg-boss #689).
const SQL_CLOCK_CALLS = String.raw`(^|[^.\w])(now|transaction_timestamp|statement_timestamp|clock_timestamp|timeofday|age)\(`
const SQL_CLOCK_KEYWORDS = String.raw`\b(CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP|LOCALTIME|LOCALTIMESTAMP)\b`
const SQL_CLOCK_INPUT_STRINGS = String.raw`'(now|today|tomorrow|yesterday)'`
const SQL_CLOCK_MESSAGE = 'SQL must read the clock through the schema-owned job_now() function (pg-boss #689)'

export default defineConfig(ignores, config, {
  languageOptions: {
    ecmaVersion: 2025,
  },
}, {
  files: ['src/**/*.ts'],
  rules: {
    'no-restricted-syntax': ['error',
      { selector: `TemplateElement[value.raw=/${SQL_CLOCK_CALLS}/i]`, message: SQL_CLOCK_MESSAGE },
      { selector: `Literal[value=/${SQL_CLOCK_CALLS}/i]`, message: SQL_CLOCK_MESSAGE },
      { selector: `TemplateElement[value.raw=/${SQL_CLOCK_KEYWORDS}/i]`, message: SQL_CLOCK_MESSAGE },
      { selector: `Literal[value=/${SQL_CLOCK_KEYWORDS}/i]`, message: SQL_CLOCK_MESSAGE },
      { selector: `TemplateElement[value.raw=/${SQL_CLOCK_INPUT_STRINGS}/i]`, message: SQL_CLOCK_MESSAGE },
      { selector: `Literal[value=/${SQL_CLOCK_INPUT_STRINGS}/i]`, message: SQL_CLOCK_MESSAGE }
    ]
  }
})
