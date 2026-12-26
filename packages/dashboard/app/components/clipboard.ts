/** Copies text. Browsers offer `navigator.clipboard` only on HTTPS and localhost. The fallback covers a dashboard on plain HTTP. */
export async function copyText (text: string): Promise<void> {
  if (navigator.clipboard) return navigator.clipboard.writeText(text)

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.append(textarea)
  try {
    textarea.focus()
    textarea.select()
    if (!document.execCommand('copy')) throw new Error('The browser refused to copy')
  } finally {
    textarea.remove()
  }
}
