/** data: test modules need absolute URLs for the pure request-safety helpers.
 * Keep the allowlist narrow: database/auth substitutions must remain isolated. */
export function resolveSecurityTestImports(code, sourceUrl) {
  return code.replace(/(["'])(\.{1,2}\/(?:[^"'\r\n]+\/)?(?:apiErrors|requestErrors|requestBody)(?:\.ts)?)\1/g,
    (_match, _quote, specifier) => JSON.stringify(new URL(specifier.endsWith(".ts") ? specifier : `${specifier}.ts`, sourceUrl).href));
}
