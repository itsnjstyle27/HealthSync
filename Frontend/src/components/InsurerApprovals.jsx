import { useCallback, useEffect, useState } from "react";
import { Building2, Check, CircleAlert, Loader2, X } from "lucide-react";
import { adminApi } from "../lib/api.js";
import { formatDate } from "../lib/format.js";

/** Insurers that signed up and cannot log in until an admin approves them. */
export default function InsurerApprovals({ accessToken, onDecided }) {
  const [insurers, setInsurers] = useState(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [decliningId, setDecliningId] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApi.listPendingInsurers(accessToken);
      setInsurers(res.data);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, [accessToken]);

  useEffect(() => {
    if (accessToken) load();
  }, [accessToken, load]);

  const decide = async (request, insurer) => {
    setBusyId(insurer._id);
    setError("");
    try {
      const res = await request(insurer._id, accessToken);
      onDecided(res.message);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
      setDecliningId(null);
    }
  };

  return (
    <section className="mt-8">
      <h2 className="font-display text-lg font-bold text-brand-900">Insurers waiting for approval</h2>
      <p className="mt-1 text-sm text-slate-500">
        Check the IRDAI registration number before you approve. An approved insurer can look up
        patients by HealthSync ID and ask them for access to their records.
      </p>

      {error && (
        <div className="mt-3 flex items-center gap-2 rounded-xl border border-rose-100 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700">
          <CircleAlert size={16} /> {error}
        </div>
      )}

      {!insurers && !error && (
        <div className="flex items-center gap-2 py-6 text-sm text-slate-400">
          <Loader2 size={16} className="animate-spin" /> Loading…
        </div>
      )}

      {insurers?.length === 0 && (
        <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-white p-6 text-center text-sm text-slate-400">
          No insurer is waiting.
        </p>
      )}

      <div className="mt-3 flex flex-col gap-3">
        {insurers?.map((insurer) => {
          const busy = busyId === insurer._id;
          const declining = decliningId === insurer._id;
          return (
            <div key={insurer._id} className="rounded-xl border border-slate-100 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 break-words">
                  <p className="flex items-center gap-2 font-display font-bold text-slate-800">
                    <Building2 size={16} className="shrink-0 text-brand-600" /> {insurer.companyName}
                  </p>
                  <p className="mt-1 text-sm text-slate-600">
                    IRDAI registration: <strong>{insurer.registrationNumber}</strong>
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    {insurer.email} · {insurer.mobileNumber} · {insurer.address.city},{" "}
                    {insurer.address.state}
                    {insurer.website && ` · ${insurer.website}`}
                  </p>
                  <p className="mt-1 text-xs text-slate-400">Applied {formatDate(insurer.createdAt)}</p>
                </div>
                {!declining && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => decide(adminApi.approveInsurer, insurer)}
                      className="flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-700 disabled:opacity-60"
                    >
                      {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDecliningId(insurer._id)}
                      className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-60"
                    >
                      <X size={12} /> Decline
                    </button>
                  </div>
                )}
              </div>

              {declining && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-700">
                  <span>Decline and delete this application? The company would have to sign up again.</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => decide(adminApi.declineInsurer, insurer)}
                      className="flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:opacity-60"
                    >
                      {busy && <Loader2 size={12} className="animate-spin" />} Yes, decline
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDecliningId(null)}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-60"
                    >
                      Keep
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
