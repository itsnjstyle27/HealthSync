import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { authApi, currentToken, setSessionHandlers } from "../lib/api.js";
import { connectSocket, disconnectSocket, reconnectSocket } from "../lib/socket.js";

const AuthContext = createContext(null);

const STORAGE_KEY = "healthsync_auth";
const SIGNED_OUT = { accessToken: null, user: null, role: null };

// The UI/routes use 'patient' | 'hospital' | 'admin'. The backend
// (Backend/src/constants/roles.js) uses 'user' | 'hospital' | 'admin', and
// Admin documents may additionally carry 'superadmin'. Translate at the API
// boundary so the rest of the app can keep using the friendlier 'patient'
// term and doesn't need to know about the admin/superadmin distinction.
const toApiRole = (appRole) => {
  if (appRole === "hospital") return "hospital";
  if (appRole === "insurance") return "insurance";
  if (appRole === "admin") return "admin";
  return "user";
};
const toAppRole = (apiRole) => {
  if (apiRole === "hospital") return "hospital";
  if (apiRole === "insurance") return "insurance";
  if (apiRole === "admin" || apiRole === "superadmin") return "admin";
  return "patient";
};

function readStoredAuth() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : SIGNED_OUT;
  } catch {
    return SIGNED_OUT;
  }
}

export function AuthProvider({ children }) {
  const [{ accessToken, user, role }, setAuth] = useState(readStoredAuth);
  const [loading, setLoading] = useState(true);

  // Persist to localStorage whenever auth state changes.
  // Note: the refresh token itself is an HttpOnly cookie set by the backend —
  // it's never accessible to JS and isn't stored here.
  useEffect(() => {
    if (accessToken) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ accessToken, user, role }));
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  }, [accessToken, user, role]);

  // `accessToken` is the one from login. lib/api.js renews it when it expires,
  // without changing this state, and signs the user out if it cannot.
  useEffect(() => {
    setSessionHandlers({ onRefreshed: reconnectSocket, onExpired: () => setAuth(SIGNED_OUT) });
  }, []);

  useEffect(() => {
    if (!accessToken) return undefined;
    connectSocket(accessToken);
    return disconnectSocket;
  }, [accessToken]);

  // On first load: check the stored session, or start one from the HttpOnly
  // refresh-token cookie when nothing is stored.
  useEffect(() => {
    let cancelled = false;

    const restoreSession = async () => {
      const stored = readStoredAuth();

      // Older hospital responses may lack a `role` field (the Hospital model
      // has no stored role) — fall back to the role we saved at login time so
      // a missing field can never silently demote a hospital to "patient".
      const resolveRole = (apiRole) => (apiRole ? toAppRole(apiRole) : stored.role || "patient");

      try {
        const token = stored.accessToken || (await authApi.refresh()).data.accessToken;
        const me = await authApi.me(token);
        if (!cancelled) {
          setAuth({ accessToken: currentToken(token), user: me.data, role: resolveRole(me.data.role) });
        }
      } catch {
        if (!cancelled) setAuth(SIGNED_OUT);
      }
    };

    restoreSession().finally(() => {
      if (!cancelled) setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Registration only creates the account (Backend/src/services/auth.service.js
  // register() does not issue tokens) — we deliberately do NOT log the user in
  // afterwards. The signup page sends them to /login instead, so they land on
  // a clean, explicit sign-in step (and so email verification, if enforced,
  // is handled by the normal login flow rather than being masked behind an
  // auto-login attempt).
  const registerPatient = (payload) => authApi.registerPatient(payload);

  const registerHospital = (payload) => authApi.registerHospital(payload);

  const registerInsurance = (payload) => authApi.registerInsurance(payload);

  const login = async ({ email, password, appRole }) => {
    const data = await authApi.login({ email, password, role: toApiRole(appRole) });
    const nextAccessToken = data.data.accessToken;
    const nextUser = data.data.user;
    // The backend authenticated this login against the requested role, so the
    // role the user picked is authoritative — never let a missing `role` field
    // on the response (e.g. hospital accounts) default the session to patient.
    setAuth({
      accessToken: nextAccessToken,
      user: nextUser,
      role: nextUser.role ? toAppRole(nextUser.role) : appRole,
    });
    return data;
  };

  const logout = async () => {
    try {
      if (accessToken) await authApi.logout(accessToken);
    } catch {
      // best-effort — clear local session regardless
    }
    setAuth(SIGNED_OUT);
  };

  const value = useMemo(
    () => ({
      accessToken,
      user,
      role,
      isAuthenticated: Boolean(accessToken),
      loading,
      registerPatient,
      registerHospital,
      registerInsurance,
      login,
      logout,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [accessToken, user, role, loading]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
}
