declare module 'virtual:pdf-worker-source' {
  /** The bundled PDF worker module, produced at build time by `scripts/pdf-worker-bundle.mjs`. */
  const source: string;
  export default source;
}
