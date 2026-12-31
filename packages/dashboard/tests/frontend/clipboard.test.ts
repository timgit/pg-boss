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

  it('gives focus back to the button that was pressed', async () => {
    const button = document.createElement('button')
    document.body.append(button)
    button.focus()
    document.execCommand = vi.fn(() => document.activeElement instanceof HTMLTextAreaElement)

    await copyText('value')
    expect(document.activeElement).toBe(button)
    button.remove()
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
