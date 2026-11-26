import { useEffect, useRef, useState } from "react";
import type { LoginRequest } from "@oak/shared";
import { api, ApiClientError } from "../../lib/api";
import { useAuth } from "../../lib/auth-context";
import { loginMessage, retryDeadline } from "./messages";

/** Submits one explicit login at a time; secure persistence precedes context navigation. Failures remain retryable. */
export function useLogin() {
  const { signIn } = useAuth();
  const busy = useRef(false);
  const mounted = useRef(true);
  const deadline = useRef(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [restriction, setRestriction] = useState<"pending" | "rejected" | undefined>();
  const [remaining, setRemaining] = useState(0);
  useEffect(() => {
    mounted.current = true;
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000));
      setRemaining(seconds);
    }, 1000);
    return () => { mounted.current = false; clearInterval(timer); };
  }, []);
  async function submit(credentials: LoginRequest): Promise<void> {
    if (busy.current || deadline.current > Date.now()) return;
    busy.current = true;
    setPending(true); setError(""); setRestriction(undefined);
    try {
      const response = await api.login(credentials);
      if (mounted.current) await signIn(response);
    } catch (failure) {
      if (!mounted.current) return;
      if (failure instanceof ApiClientError && failure.code === "RATE_LIMITED") {
        deadline.current = retryDeadline(failure.retryAfter);
        setRemaining(Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000)));
      }
      if (failure instanceof ApiClientError && failure.code === "ACCOUNT_PENDING_APPROVAL") setRestriction("pending");
      else if (failure instanceof ApiClientError && failure.code === "TRIAL_REJECTED") setRestriction("rejected");
      else setError(loginMessage(failure));
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  }
  function clearCredentialFeedback(): void {
    setRestriction(undefined);
    if (deadline.current <= Date.now()) setError("");
  }

  return { submit, pending, error, remaining, restriction, clearCredentialFeedback };
}
