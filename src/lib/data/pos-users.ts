import {
  asRecord,
  cleanFullName,
  normalizePermissions,
  normalizeUsername,
  parsePosSession,
  parsePosUser,
  validateFullName,
  validatePassword,
  validateUsername,
  type PosPermissions,
  type PosSession,
  type PosUser,
} from "@/lib/auth/pos-user";
import type { AppDb } from "@/lib/data/db";
import type { Database, UserRole } from "@/types/database";

const RPC_TIMEOUT_MS = 15_000;
const NETWORK_ERROR = "تعذر الاتصال بالخادم. تحقق من الشبكة ثم أعد المحاولة.";
const MISSING_FUNCTION_ERROR = "دوال تسجيل الدخول غير مثبتة في قاعدة البيانات.";

type RpcError = { code?: string; message?: string };
type Failure = { ok: false; error: string };
type UpdateArgs = Database["public"]["Functions"]["update_pos_user"]["Args"];

export type StoreUserRow = PosUser & { last_login_at: string | null };

export function isMissingFunction(error: RpcError | null): boolean {
  return Boolean(
    error &&
      (error.code === "PGRST202" ||
        error.code === "42883" ||
        error.message?.includes("Could not find the function")),
  );
}

function describeRpcError(scope: string, error: RpcError, fallback: string): string {
  console.warn(`${scope} failed`, error.code || "network");
  if (isMissingFunction(error)) {
    return MISSING_FUNCTION_ERROR;
  }
  return error.code ? fallback : NETWORK_ERROR;
}

/** Reads the `{ ok, error }` envelope the user functions return. */
function readEnvelope(
  scope: string,
  result: { data: unknown; error: RpcError | null },
  fallback: string,
): { ok: true; body: Record<string, unknown> } | Failure {
  if (result.error) {
    return { ok: false, error: describeRpcError(scope, result.error, fallback) };
  }
  const body = asRecord(Array.isArray(result.data) ? result.data[0] : result.data);
  if (!body || body.ok !== true) {
    const message = typeof body?.error === "string" ? body.error.trim() : "";
    return { ok: false, error: message || fallback };
  }
  return { ok: true, body };
}

const timeout = () => AbortSignal.timeout(RPC_TIMEOUT_MS);

export async function authenticatePosUser(
  db: AppDb,
  username: string,
  password: string,
): Promise<{ ok: true; session: PosSession } | Failure> {
  const result = await db
    .rpc("authenticate_pos_user", { p_username: normalizeUsername(username), p_password: password })
    .abortSignal(timeout());
  const outcome = readEnvelope(
    "authenticate_pos_user",
    result,
    "اسم المستخدم أو كلمة المرور غير صحيحة.",
  );
  if (!outcome.ok) {
    return outcome;
  }

  const session = parsePosSession({
    user: outcome.body.user,
    token: outcome.body.session_token,
    signed_in_at: new Date().toISOString(),
  });
  if (!session) {
    return { ok: false, error: "تعذر قراءة بيانات الحساب." };
  }
  if (!session.user.is_active) {
    return { ok: false, error: "هذا الحساب غير نشط. تواصل مع المدير." };
  }
  return { ok: true, session };
}

export async function listPosUsers(
  db: AppDb,
): Promise<{ ok: true; users: StoreUserRow[] } | Failure> {
  const { data, error } = await db.rpc("list_pos_users").abortSignal(timeout());
  if (error) {
    return { ok: false, error: describeRpcError("list_pos_users", error, "تعذر تحميل المستخدمين.") };
  }
  const body = asRecord(data);
  const rows = body && body.ok !== false && Array.isArray(body.users) ? body.users : data;
  if (rows !== null && !Array.isArray(rows)) {
    return { ok: false, error: "تعذر تحميل المستخدمين." };
  }

  const users = (rows ?? []).flatMap((row) => {
    const user = parsePosUser(row);
    const lastLogin = asRecord(row)?.last_login_at;
    return user ? [{ ...user, last_login_at: typeof lastLogin === "string" ? lastLogin : null }] : [];
  });
  return { ok: true, users };
}

export async function createPosUser(
  db: AppDb,
  input: {
    username: string;
    password: string;
    fullName: string;
    role: UserRole;
    permissions: PosPermissions | null;
  },
): Promise<{ ok: true; id: string } | Failure> {
  const invalid =
    validateFullName(input.fullName) ?? validateUsername(input.username) ?? validatePassword(input.password);
  if (invalid) {
    return { ok: false, error: invalid };
  }

  const result = await db
    .rpc("create_pos_user", {
      p_username: normalizeUsername(input.username),
      p_password: input.password,
      p_full_name: cleanFullName(input.fullName),
      p_role: input.role,
      p_permissions: input.permissions ? normalizePermissions(input.permissions, input.role) : null,
    })
    .abortSignal(timeout());
  const outcome = readEnvelope("create_pos_user", result, "تعذر إنشاء المستخدم.");
  if (!outcome.ok) {
    return outcome;
  }
  return { ok: true, id: typeof outcome.body.id === "string" ? outcome.body.id : "" };
}

export async function updatePosUser(
  db: AppDb,
  input: {
    actorId: string;
    userId: string;
    fullName?: string;
    role?: UserRole;
    isActive?: boolean;
    permissions?: PosPermissions;
    newPassword?: string;
  },
): Promise<{ ok: true } | Failure> {
  if (input.userId === input.actorId) {
    if (input.isActive === false) {
      return { ok: false, error: "لا يمكن تعطيل حسابك الحالي." };
    }
    if (input.role !== undefined && input.role !== "admin") {
      return { ok: false, error: "لا يمكن تغيير دور حسابك الحالي." };
    }
  }

  const invalid =
    (input.fullName !== undefined ? validateFullName(input.fullName) : null) ??
    (input.newPassword !== undefined ? validatePassword(input.newPassword) : null);
  if (invalid) {
    return { ok: false, error: invalid };
  }

  const args: UpdateArgs = { p_target_id: input.userId, p_actor_id: input.actorId };
  if (input.fullName !== undefined) args.p_full_name = cleanFullName(input.fullName);
  if (input.role !== undefined) args.p_role = input.role;
  if (input.isActive !== undefined) args.p_is_active = input.isActive;
  if (input.permissions !== undefined) {
    args.p_permissions = normalizePermissions(input.permissions, input.role ?? "cashier");
  }
  if (input.newPassword !== undefined) args.p_new_password = input.newPassword;

  const result = await db.rpc("update_pos_user", args).abortSignal(timeout());
  const outcome = readEnvelope("update_pos_user", result, "تعذر حفظ بيانات المستخدم.");
  return outcome.ok ? { ok: true } : outcome;
}
