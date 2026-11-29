/** esbuild's "text" loader: the file's content as a string (esbuild.config.mjs, scripts/test.mjs). */
declare module "*.py" {
  const text: string;
  export default text;
}
