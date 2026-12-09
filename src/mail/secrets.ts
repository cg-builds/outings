import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Passwords (the Gmail app password) live in %APPDATA%\Outings\secrets.json, never in the repo or
 * the YAML configs. On Windows each value is encrypted with DPAPI for the current user, so the
 * file is useless on another account or PC. An environment variable can override, for testing.
 * Values go to PowerShell on stdin, never on a command line, and are never logged.
 */

export class SecretError extends Error {
  override name = "SecretError";
}

const PREFIX = "dpapi:";

function powershell(script: string, input: string): string {
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { input, encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  if (r.status !== 0) throw new SecretError("Windows couldn't protect or read the secret.");
  return r.stdout.trim();
}

const PROTECT =
  "Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd(); " +
  "$b=[Text.Encoding]::UTF8.GetBytes($t); " +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))";

const UNPROTECT =
  "Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd().Trim(); " +
  "$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($t),$null,'CurrentUser'); " +
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))";

export function protect(value: string): string {
  if (process.platform !== "win32") return value;
  return PREFIX + powershell(PROTECT, value);
}

export function unprotect(stored: string): string {
  if (!stored.startsWith(PREFIX)) return stored;
  if (process.platform !== "win32") throw new SecretError("This secret was protected on Windows.");
  return powershell(UNPROTECT, stored.slice(PREFIX.length));
}

export function secretsFile(configDir: string): string {
  return join(configDir, "secrets.json");
}

function readAll(configDir: string): Record<string, string> {
  const file = secretsFile(configDir);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    throw new SecretError(`${file} is not valid JSON.`);
  }
}

/** Env var name for a secret: "imap:gmail-newsletters" gives OUTINGS_SECRET_IMAP_GMAIL_NEWSLETTERS. */
export function envName(name: string): string {
  return `OUTINGS_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

export function getSecret(configDir: string, name: string): string | null {
  const fromEnv = process.env[envName(name)];
  if (fromEnv) return fromEnv;
  const stored = readAll(configDir)[name];
  return stored ? unprotect(stored) : null;
}

export function setSecret(configDir: string, name: string, value: string): void {
  const all = readAll(configDir);
  all[name] = protect(value);
  writeFileSync(secretsFile(configDir), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}
