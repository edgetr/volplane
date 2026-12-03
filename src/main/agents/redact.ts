// Keys, tokens, passwords and long opaque strings as they appear in commands and error text, removed
// before anything a program Volplane runs printed is shown or saved.
const LABELED = /(["']?\b(?:pass(?:word|wd|phrase)?|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|api[_-]?key|auth(?:orization)?)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi
const SECRETS = [
  /\b(?:sk|pk|rk)-[\w-]{6,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_\w{10,}/g,
  /\bxox[abprs]-[\w-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[\w.~+/-]{8,}=*/gi,
  // The keychain password's shape, whatever its value: 16 random bytes in base64, 22 characters and
  // "==", standing alone.
  /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/]{22}==(?![A-Za-z0-9+/=_-])/g,
  // A long opaque run (a key, a hash, an ID). A slash ends one, so paths and URLs stay readable.
  /[A-Za-z0-9+_=-]{32,}/g
]
export function redact(value: string) {
  return SECRETS.reduce((text, pattern) => text.replace(pattern, '…'), value).replace(LABELED, '$1…')
}
