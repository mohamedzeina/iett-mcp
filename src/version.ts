import { createRequire } from "node:module";

/**
 * The package version, read from package.json so releases only change one
 * place. Works from both src/ and dist/, which sit one level below the
 * package root; npm always ships package.json.
 */
export const VERSION: string = createRequire(import.meta.url)("../package.json").version;
