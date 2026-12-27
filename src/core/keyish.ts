const KEYISH = [
  /\.pem$/i, /\.key$/i, /\.pfx$/i, /\.p12$/i, /\.jks$/i, /\.keystore$/i, /\.pkcs12$/i, /\.crt$/i, /\.cer$/i,
  /^id_rsa$/, /^id_ed25519$/, /^id_ecdsa$/, /^id_dsa$/,
  // Credential dotfiles and secret stores — never index these.
  /^\.env(\..+)?$/i, /^\.npmrc$/, /^\.netrc$/i, /^\.pgpass$/, /^\.htpasswd$/, /^\.git-credentials$/,
  /^credentials$/i, /\.tfstate(\.backup)?$/, /^secrets?\.(json|ya?ml|toml|properties)$/i,
];
/** Directories whose entire contents are credential material. */
const KEYISH_DIRS = new Set([".aws", ".ssh", ".gnupg", ".kube", ".docker"]);
export function isKeyishPath(p: string): boolean {
  const segments = p.split("/");
  const b = segments.pop() || "";
  if (segments.some(s => KEYISH_DIRS.has(s.toLowerCase()))) return true;
  return KEYISH.some(r => r.test(b));
}
