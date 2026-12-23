const REDACTED = "[redacted]";

// Text is cut before it is scrubbed, so a key or quoted secret may have lost its end.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

// A quoted value, also inside JSON that was itself written into a string, where the closing quote
// has exactly as many backslashes as the opening one. Unclosed quotes redact to the end of text.
const QUOTED = String.raw`(?<!\\)(?<slashes>\\+)"(?:[\s\S]*?(?<!\\)\k<slashes>"|[^"]*"|[\s\S]*)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'[^']*(?:'|$)`;

// An unquoted value after `name:` or `name =`: one run without spaces that holds a digit or a symbol
// no word or code name has. A value of letters only cannot be told from a word.
const UNQUOTED_TOKEN = String.raw`(?=[^\s"'&;|]{0,99}[\d!@#$%^*+=~])(?:(?=[^\s"'&;|]{0,99}[A-Za-z])[^\s"'&;|]{6,}|[^\s"'&;|]{8,})`;

const ASSIGNED_SECRET = new RegExp(
  String.raw`((?<![\w-])[\w-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY)=)(?!\$|\[redacted\])(?:${QUOTED}|[^\s"'&;|]+)`,
  "gi",
);

/** The same names in lower case, as config files, JSON, YAML, headers and tool inputs write them. */
const NAMED_SECRET = new RegExp(
  String.raw`((?<![\w-])[\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)\\*["']?\s*[:=]\s*)(?!\$|\[redacted\])(?:${QUOTED}|${UNQUOTED_TOKEN})`,
  "gi",
);

const WEBHOOK_PATH_TOKEN =
  /((?<!\\)\\*\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)(?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+/g;

const URL_QUERY_SECRET =
  /([?&](?:token|access_token|api[_-]?key|apikey|secret|wsTicket|dpop|auth|signature|sig|x-amz-signature)=)(?!\[redacted\])[^&#\s"'\\]+/gi;

const URL_USERINFO_SECRET =
  /([a-z][a-z0-9+.-]{0,20}:\\*\/\\*\/)(?!\[redacted\])[^/\s@:"'`\\]+:[^/\s@"'`\\]+@/gi;

const AUTH_HEADER_TOKEN =
  /(\bAuthorization\\*["']?\s*:\s*\\*["']?(?:Bearer|Basic|Token|DPoP)\s+)(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/gi;

const BEARER_TOKEN = /(\bBearer\s+)(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/gi;

const API_KEY_PREFIX =
  /\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|sk-(?:live-|test-|proj-|ant-api\d*-)?[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;

const SENSITIVE_PATH =
  /(?:(?<![A-Za-z0-9._-])|(?<=(?:^|\s)-[A-Za-z]))(?:~|(?:\/[A-Za-z0-9._-]+)+)\/(?:\.t3\/userdata(?:\/[^\s"'`\\]*)?|\.ssh\/(?:id_[A-Za-z0-9_.-]+|authorized_keys|known_hosts|config)|\.aws\/credentials|\.gnupg(?:\/[^\s"'`\\]*)?)/g;

const REPLACEMENTS = [
  [PRIVATE_KEY_BLOCK, REDACTED],
  [WEBHOOK_PATH_TOKEN, `$1${REDACTED}`],
  [URL_QUERY_SECRET, `$1${REDACTED}`],
  [URL_USERINFO_SECRET, `$1${REDACTED}@`],
  [AUTH_HEADER_TOKEN, `$1${REDACTED}`],
  [BEARER_TOKEN, `$1${REDACTED}`],
  [ASSIGNED_SECRET, `$1${REDACTED}`],
  [NAMED_SECRET, `$1${REDACTED}`],
  [API_KEY_PREFIX, REDACTED],
  [SENSITIVE_PATH, REDACTED],
] as const;

/** Redacts credentials, bearer tokens, webhook secrets and sensitive host paths. */
export const scrubSecrets = (text: string): string =>
  REPLACEMENTS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    text,
  );
