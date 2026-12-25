import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const DEFAULT_MAX_READ_CHARS = 16000;
const MAX_READ_CHARS = 64000;
const DEFAULT_MAX_FILES = 100;
const MAX_FILES = 200;
const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_SCAN_ENTRIES = 1000;
const MAX_DIRECTORY_DEPTH = 2;

export const SHARED_REQUIREMENTS_ERROR_CODES = Object.freeze({
  INVALID_CONFIG: 'SHARED_REQUIREMENTS_INVALID_CONFIG',
  UNAVAILABLE: 'SHARED_REQUIREMENTS_UNAVAILABLE',
  INVALID_PATH: 'SHARED_REQUIREMENTS_INVALID_PATH',
  NOT_FOUND: 'SHARED_REQUIREMENTS_NOT_FOUND',
  NOT_A_DOCUMENT: 'SHARED_REQUIREMENTS_NOT_A_DOCUMENT',
  OUTSIDE_ROOT: 'SHARED_REQUIREMENTS_OUTSIDE_ROOT',
  TOO_LARGE: 'SHARED_REQUIREMENTS_TOO_LARGE',
  INVALID_OFFSET: 'SHARED_REQUIREMENTS_INVALID_OFFSET',
});

export class SharedRequirementsError extends Error {
  constructor(message, code = SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE, options) {
    super(message, options);
    this.name = 'SharedRequirementsError';
    this.code = code;
  }
}

function boundedInteger(name, value, fallback, min, max) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new SharedRequirementsError(
      `${name} must be an integer between ${min} and ${max}`,
      SHARED_REQUIREMENTS_ERROR_CODES.INVALID_CONFIG,
    );
  }
  return number;
}

export function resolveSharedRequirementsConfig(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SharedRequirementsError(
      'sharedRequirements must be an object',
      SHARED_REQUIREMENTS_ERROR_CODES.INVALID_CONFIG,
    );
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new SharedRequirementsError(
      'sharedRequirements.enabled must be a boolean',
      SHARED_REQUIREMENTS_ERROR_CODES.INVALID_CONFIG,
    );
  }
  const maxReadChars = boundedInteger(
    'sharedRequirements.maxReadChars',
    raw.maxReadChars,
    DEFAULT_MAX_READ_CHARS,
    64,
    MAX_READ_CHARS,
  );
  const maxFiles = boundedInteger(
    'sharedRequirements.maxFiles',
    raw.maxFiles,
    DEFAULT_MAX_FILES,
    1,
    MAX_FILES,
  );
  if (raw.enabled !== true) {
    return { enabled: false, root: null, maxReadChars, maxFiles };
  }
  if (typeof raw.root !== 'string' || !raw.root.trim()) {
    throw new SharedRequirementsError(
      'sharedRequirements.root must be a non-empty absolute directory path when enabled',
      SHARED_REQUIREMENTS_ERROR_CODES.INVALID_CONFIG,
    );
  }
  const root = raw.root.trim();
  if (root.includes('\0') || !isAbsolute(root)) {
    throw new SharedRequirementsError(
      'sharedRequirements.root must be an absolute directory path without NUL bytes',
      SHARED_REQUIREMENTS_ERROR_CODES.INVALID_CONFIG,
    );
  }
  return { enabled: true, root: resolve(root), maxReadChars, maxFiles };
}

function isMarkdownName(name) {
  return name.toLowerCase().endsWith('.md');
}

function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF;
}

function isLowSurrogate(code) {
  return code >= 0xDC00 && code <= 0xDFFF;
}

/**
 * Read-only view of the team's living requirement documents. Nothing is cached:
 * each call reopens the configured directory and reads the current file text.
 * The class has no write path and never creates directories.
 */
export class SharedRequirements {
  constructor({ root, maxReadChars = DEFAULT_MAX_READ_CHARS, maxFiles = DEFAULT_MAX_FILES } = {}) {
    if (typeof root !== 'string' || !root.trim() || root.includes('\0') || !isAbsolute(root)) {
      throw new SharedRequirementsError(
        'SharedRequirements requires an absolute root directory',
        SHARED_REQUIREMENTS_ERROR_CODES.INVALID_CONFIG,
      );
    }
    this.root = resolve(root);
    this.maxReadChars = boundedInteger('maxReadChars', maxReadChars, DEFAULT_MAX_READ_CHARS, 64, MAX_READ_CHARS);
    this.maxFiles = boundedInteger('maxFiles', maxFiles, DEFAULT_MAX_FILES, 1, MAX_FILES);
  }

  async #canonicalRoot() {
    let canonical;
    try {
      canonical = await realpath(this.root);
      const info = await stat(canonical);
      if (!info.isDirectory()) {
        throw new SharedRequirementsError(
          'The configured shared requirements root is not a directory',
          SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
        );
      }
      return canonical;
    } catch (error) {
      if (error instanceof SharedRequirementsError) throw error;
      throw new SharedRequirementsError(
        'The shared requirements directory is currently unavailable; no cached or inferred requirements were used.',
        SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
        { cause: error },
      );
    }
  }

  #validateRelativePath(file) {
    if (typeof file !== 'string' || !file.trim()) {
      throw new SharedRequirementsError(
        'file must be a relative Markdown path from bot_shared_requirement_list',
        SHARED_REQUIREMENTS_ERROR_CODES.INVALID_PATH,
      );
    }
    const normalized = file.trim().replaceAll('\\', '/');
    const parts = normalized.split('/');
    if (
      normalized.includes('\0')
      || normalized.startsWith('/')
      || isAbsolute(normalized)
      || /^[A-Za-z]:/.test(normalized)
      || parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))
    ) {
      throw new SharedRequirementsError(
        'file must stay inside the shared requirements directory; absolute paths, hidden names, and traversal are not allowed',
        SHARED_REQUIREMENTS_ERROR_CODES.INVALID_PATH,
      );
    }
    if (!isMarkdownName(parts[parts.length - 1])) {
      throw new SharedRequirementsError(
        'Only Markdown (.md) shared requirement documents can be read',
        SHARED_REQUIREMENTS_ERROR_CODES.INVALID_PATH,
      );
    }
    return { normalized, parts };
  }

  /** Return Markdown documents under the root, bounded by maxFiles and depth. */
  async list() {
    const root = await this.#canonicalRoot();
    const discovered = [];
    let scanned = 0;
    let truncated = false;
    let stop = false;

    const walk = async (directory, parentParts, depth) => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        throw new SharedRequirementsError(
          'Unable to list the shared requirements directory; nothing was loaded or inferred.',
          SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
          { cause: error },
        );
      }
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      for (const entry of entries) {
        if (stop) return;
        if (entry.name.startsWith('.')) continue;
        if (++scanned > MAX_SCAN_ENTRIES) {
          truncated = true;
          stop = true;
          return;
        }
        if (entry.isSymbolicLink()) continue;
        const full = join(directory, entry.name);
        let isDirectory = entry.isDirectory();
        let isFile = entry.isFile();
        if (!isDirectory && !isFile) {
          // Some network filesystems do not populate Dirent types; stat is a
          // fallback only for that unknown case, never for symlinks.
          try {
            const info = await stat(full);
            isDirectory = info.isDirectory();
            isFile = info.isFile();
          } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw new SharedRequirementsError(
              'Unable to inspect a shared requirements entry; the listing is incomplete.',
              SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
              { cause: error },
            );
          }
        }
        const parts = [...parentParts, entry.name];
        if (isDirectory) {
          if (depth < MAX_DIRECTORY_DEPTH) await walk(full, parts, depth + 1);
          continue;
        }
        if (!isFile || !isMarkdownName(entry.name)) continue;
        if (discovered.length >= this.maxFiles) {
          truncated = true;
          stop = true;
          return;
        }
        discovered.push({ path: parts.join('/'), full });
      }
    };

    await walk(root, [], 0);
    const files = [];
    for (const item of discovered) {
      try {
        const info = await stat(item.full);
        if (info.isFile()) {
          files.push({ path: item.path, size: info.size, updatedAt: info.mtime.toISOString() });
        }
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw new SharedRequirementsError(
          'Unable to inspect a shared requirement document; the listing is incomplete.',
          SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
          { cause: error },
        );
      }
    }
    return { files, truncated };
  }

  /** Read a fresh, bounded slice of one Markdown file below the root. */
  async read(file, { offset = 0 } = {}) {
    const root = await this.#canonicalRoot();
    const { normalized, parts } = this.#validateRelativePath(file);
    if (!Number.isInteger(offset) || offset < 0) {
      throw new SharedRequirementsError(
        'offset must be a non-negative integer',
        SHARED_REQUIREMENTS_ERROR_CODES.INVALID_OFFSET,
      );
    }
    const candidate = resolve(root, ...parts);
    let actual;
    try {
      actual = await realpath(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new SharedRequirementsError(
          `Shared requirement document not found: ${normalized}. Call bot_shared_requirement_list for the current file names.`,
          SHARED_REQUIREMENTS_ERROR_CODES.NOT_FOUND,
          { cause: error },
        );
      }
      throw new SharedRequirementsError(
        'Unable to resolve the shared requirement document; no cached or inferred text was used.',
        SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
        { cause: error },
      );
    }
    const contained = relative(root, actual);
    if (!contained || contained === '..' || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
      throw new SharedRequirementsError(
        'The requested document resolves outside the shared requirements directory and cannot be read',
        SHARED_REQUIREMENTS_ERROR_CODES.OUTSIDE_ROOT,
      );
    }
    let raw;
    let info;
    try {
      const first = await stat(actual);
      if (!first.isFile()) {
        throw new SharedRequirementsError(
          `Not a shared requirement document: ${normalized}`,
          SHARED_REQUIREMENTS_ERROR_CODES.NOT_A_DOCUMENT,
        );
      }
      if (first.size > MAX_DOCUMENT_BYTES) {
        throw new SharedRequirementsError(
          `Shared requirement document ${normalized} exceeds the 256 KiB living-document limit; split it into smaller files`,
          SHARED_REQUIREMENTS_ERROR_CODES.TOO_LARGE,
        );
      }
      raw = await readFile(actual);
      if (raw.byteLength > MAX_DOCUMENT_BYTES) {
        throw new SharedRequirementsError(
          `Shared requirement document ${normalized} exceeds the 256 KiB living-document limit; split it into smaller files`,
          SHARED_REQUIREMENTS_ERROR_CODES.TOO_LARGE,
        );
      }
      info = await stat(actual);
    } catch (error) {
      if (error instanceof SharedRequirementsError) throw error;
      throw new SharedRequirementsError(
        'Unable to read the shared requirement document right now; no cached or inferred text was used.',
        SHARED_REQUIREMENTS_ERROR_CODES.UNAVAILABLE,
        { cause: error },
      );
    }
    if (!info.isFile()) {
      throw new SharedRequirementsError(
        `Not a shared requirement document: ${normalized}`,
        SHARED_REQUIREMENTS_ERROR_CODES.NOT_A_DOCUMENT,
      );
    }
    const text = raw.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    // Offsets use JavaScript UTF-16 code units, like String#length. Align both
    // ends to Unicode code points so a bounded slice never splits an emoji or
    // other supplementary character into an unpaired surrogate.
    let start = Math.min(offset, text.length);
    if (start > 0 && start < text.length
      && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
      start += 1;
    }
    let end = Math.min(start + this.maxReadChars, text.length);
    if (end > start && end < text.length
      && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
      end -= 1;
    }
    const slice = text.slice(start, end);
    return {
      file: normalized,
      size: info.size,
      updatedAt: info.mtime.toISOString(),
      text: slice,
      offset: start,
      totalChars: text.length,
      hasMore: start + slice.length < text.length,
    };
  }
}
