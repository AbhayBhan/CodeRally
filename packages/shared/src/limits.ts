// Size limits shared by the editor, the API and the compiler.
// Workspace projects carry package.json and lockfiles, so files and projects are larger than in the alpha.
export const limit = { files: 600, fileBytes: 1_000_000, projectBytes: 4_000_000, bundle: 5_000_000 }
export const packages = ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime']
export const entry = 'src/main.tsx'
