import {
  POS_SESSION_COOKIE,
  decodePosSession,
  parsePosSession,
  type PosSession,
  type PosUser,
} from "@/lib/auth/pos-user";
import { clearSessionCache } from "@/lib/cache/session-cache";
import { instanceScoped } from "@/lib/instance";
import { clearCachedShells, kvGet, kvSet } from "@/lib/offline-db";

const STORAGE_KEY = instanceScoped("manzuma.pos-session.v1");
const IDB_KEY = "auth.session";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

let signedOut = false;

function readCookie(): string | null {
  const prefix = `${POS_SESSION_COOKIE}=`;
  const match = document.cookie.split("; ").find((part) => part.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

function writeCookie(value: string, maxAge: number): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${POS_SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
}

function writeTabSession(session: PosSession): void {
  const raw = JSON.stringify(session);
  try {
    window.sessionStorage.setItem(STORAGE_KEY, raw);
  } catch (error) {
    console.warn("session kept in IndexedDB only", error);
  }
  // Route guards on the server cannot read browser storage, so they get a copy.
  writeCookie(encodeURIComponent(raw), COOKIE_MAX_AGE);
}

/** Synchronous read for code that runs before IndexedDB answers. */
export function readPosSession(): PosSession | null {
  if (typeof window === "undefined" || signedOut) {
    return null;
  }
  try {
    const stored = decodePosSession(window.sessionStorage.getItem(STORAGE_KEY));
    if (stored) {
      return stored;
    }
  } catch (error) {
    console.warn("session storage unavailable", error);
  }
  return decodePosSession(readCookie());
}

export async function restorePosSession(): Promise<PosSession | null> {
  const session = readPosSession() ?? (signedOut ? null : parsePosSession(await kvGet(IDB_KEY)));
  if (session && !signedOut) {
    writeTabSession(session);
    return session;
  }
  return null;
}

export async function savePosSession(session: PosSession): Promise<void> {
  signedOut = false;
  writeTabSession(session);
  if (!(await kvSet(IDB_KEY, session))) {
    console.warn("session could not be saved to IndexedDB");
  }
}

export async function updatePosSessionUser(user: PosUser): Promise<void> {
  const session = readPosSession();
  if (session?.user.id === user.id && JSON.stringify(session.user) !== JSON.stringify(user)) {
    await savePosSession({ ...session, user });
  }
}

export async function clearPosSession(): Promise<void> {
  signedOut = true;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    console.warn("session storage unavailable", error);
  }
  writeCookie("", 0);
  clearSessionCache();
  await Promise.all([kvSet(IDB_KEY, null), clearCachedShells()]);
}
