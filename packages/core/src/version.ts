import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readCoreExtractorVersion(): string {
  try {
    const metaUrl = typeof import.meta !== 'undefined' ? import.meta.url : undefined;
    if (typeof metaUrl !== 'string' || !metaUrl.startsWith('file:')) {
      return '0.2.47';
    }
    const here = path.dirname(fileURLToPath(metaUrl));
    for (const rel of ['../package.json', '../../package.json']) {
      const candidate = path.resolve(here, rel);
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (
        (parsed?.name === '@getchomp/core' || parsed?.name === '@chomp/core') &&
        typeof parsed.version === 'string' &&
        parsed.version.trim()
      ) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Non-Node / Cloudflare Worker / bundled ESM fallback
  }
  return '0.2.47';
}

/** Canonical extractor version read from `@chomp/core`'s `package.json`. */
export const CORE_EXTRACTOR_VERSION: string = readCoreExtractorVersion();
