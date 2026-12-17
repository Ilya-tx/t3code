const REDACTED = "[redacted]";

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const WEBHOOK_PATH_TOKEN =
  /(\\*\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)(?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+/g;

const URL_QUERY_SECRET =
  /([?&](?:token|access_token|api_key|apikey|secret|wsTicket|dpop|auth|signature|sig)=)(?!\[redacted\])[^&#\s"'\\]+/gi;

const URL_USERINFO_SECRET =
  /([a-z][a-z0-9+.-]*:\/\/)(?!\[redacted\])[^/\s@"'`\\]+:[^/\s@"'`\\]+@/gi;

const AUTH_HEADER_TOKEN =
  /(\bAuthorization:\s*(?:Bearer|Basic|Token|DPoP)\s+)(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/gi;

const BEARER_TOKEN = /(\bBearer\s+)(?!\[redacted\])[A-Za-z0-9._~+/=-]{6,}/gi;

const API_KEY_PREFIX =
  /\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|sk-(?:live-|test-|proj-|ant-api\d*-)?[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;

const SENSITIVE_PATH =
  /(?:~|(?:\/[A-Za-z0-9._-]+)+)\/(?:\.t3\/userdata(?:\/[^\s"'`\\]*)?|\.ssh\/(?:id_[A-Za-z0-9_.-]+|authorized_keys|known_hosts|config)|\.aws\/credentials|\.gnupg(?:\/[^\s"'`\\]*)?)/g;

const replaceAndCount = (
  input: string,
  pattern: RegExp,
  replacer: string | ((...args: ReadonlyArray<string>) => string),
): { readonly text: string; readonly count: number } => {
  let count = 0;
  const text =
    typeof replacer === "string"
      ? input.replace(pattern, (...args) => {
          count += 1;
          const match = args[0] as string;
          if (replacer.includes("$1")) {
            const group1 = args[1] as string;
            return replacer.replace("$1", group1);
          }
          return match.length > 0 ? replacer : match;
        })
      : input.replace(pattern, (...args) => {
          count += 1;
          return replacer(...(args as ReadonlyArray<string>));
        });
  return { text, count };
};

export interface ScrubResult {
  readonly scrubbedText: string;
  readonly scrubbedCount: number;
}

/** Redacts credentials, bearer tokens, webhook query secrets, and sensitive host paths at index time. */
export function scrubSecrets(text: string): ScrubResult {
  let current = text;
  let total = 0;

  for (const [pattern, replacement] of [
    [PRIVATE_KEY_BLOCK, REDACTED],
    [WEBHOOK_PATH_TOKEN, `$1${REDACTED}`],
    [URL_QUERY_SECRET, `$1${REDACTED}`],
    [URL_USERINFO_SECRET, `$1${REDACTED}@`],
    [AUTH_HEADER_TOKEN, `$1${REDACTED}`],
    [BEARER_TOKEN, `$1${REDACTED}`],
    [API_KEY_PREFIX, REDACTED],
    [SENSITIVE_PATH, REDACTED],
  ] as const) {
    const next = replaceAndCount(current, pattern, replacement);
    current = next.text;
    total += next.count;
  }

  return { scrubbedText: current, scrubbedCount: total };
}
