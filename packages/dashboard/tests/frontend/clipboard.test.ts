import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyText } from '~/components/clipboard'

describe('copyText on plain HTTP', () => {
  const { execCommand } = document

  beforeEach(() => {
    vi.stubGlobal('navigator', { clipboard: undefined })
  })

  afterEach(() => {
    document.execCommand = execCommand
    vi.unstubAllGlobals()
  })

  it('rejects when the browser refuses to copy', async () => {
    document.execCommand = vi.fn(() => false)

    await expect(copyText('value')).rejects.toThrow('The browser refused to copy')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('passes on an exception and removes the textarea', async () => {
    const error = new Error('copy failed')
    document.execCommand = vi.fn(() => { throw error })

    await expect(copyText('value')).rejects.toBe(error)
    expect(document.querySelector('textarea')).toBeNull()
  })
})
