import { compile } from './compile.ts'
process.once('message', async (input) => {
  const { files, check } = input as { files: Parameters<typeof compile>[0]; check?: string[] }
  try {
    process.send!(await compile(files, check))
  } catch {
    process.send!({
      errors: [{ message: 'Project exceeds compiler limits or includes invalid files.' }],
    })
  }
})
