// WebAssembly the Worker imports. Wrangler bundles each as a module compiled at upload, since a Worker may not compile
// WebAssembly at run time; Bun's loader gives the file's path instead.
declare module "@phi-ag/argon2/argon2.wasm" {
  const module: WebAssembly.Module | string;
  export default module;
}
