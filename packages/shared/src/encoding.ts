// Byte length and base64 helpers that work in browsers and Node.js.
export function bytes(s: string) {
  return new TextEncoder().encode(s).length
}
export function to64(data: Uint8Array) {
  let s = ''
  for (let i = 0; i < data.length; i += 8192) s += String.fromCharCode(...data.subarray(i, i + 8192))
  return btoa(s)
}
export function from64(s: string) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
}
