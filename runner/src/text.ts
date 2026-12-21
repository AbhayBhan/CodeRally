// Terminal output as plain text for Rally: escape sequences removed, and for lines redrawn with
// carriage returns, such as progress bars, only the text shown last.
export function plain(text: string) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b[@-Z\\-_=>78c]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.replace(/\r+$/, '').split('\r')
      return (parts.findLast((p) => p.length) ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    })
    .join('\n')
}
