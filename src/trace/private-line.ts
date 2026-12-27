const invisible = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
export const clean = (v: string) => !invisible.test(v);
export function privateLine(v: string) {
  return (
    !clean(v) ||
    /[a-zA-Z0-9+/_-]{48,}/.test(v) ||
    /(?:[\w.+-]@[\w.-]+\.[a-z]{2,}|-----BEGIN .*PRIVATE KEY|bearer\s+\S+|(?:password|passwd|secret|api[_-]?key|access[_-]?token|token|authorization)["']?\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10,}|:\/\/[^\s/]+@)/i.test(
      v,
    )
  );
}
