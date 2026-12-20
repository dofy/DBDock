import { useId, useLayoutEffect, useRef, useState } from "react";
import { errText } from "../api";

// Reserve synchronously, including while a file picker or confirmation is open.
export function useConnectionAction() {
  const locked = useRef(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const errorRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (error && !pending) errorRef.current?.focus();
  }, [error, pending]);

  const run = async (name: string, action: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setPending(name);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(errText(e instanceof Error ? e.message : e));
    } finally {
      locked.current = false;
      setPending("");
    }
  };
  return { busy: !!pending, pending, run, error, setError, errorRef };
}

export function useFieldError() {
  const id = useId();
  const [error, setError] = useState<{ field: string; message: string }>();
  useLayoutEffect(() => {
    if (error) document.getElementById(id + error.field)?.focus();
  }, [error, id]);
  const field = (key: string) => ({
    id: id + key,
    "aria-invalid": error?.field === key || undefined,
    "aria-describedby": error?.field === key ? id + "-error" : undefined,
  });
  return {
    id, field, error, clear: () => setError(undefined),
    invalid: (field: string, message: string) => setError({ field, message }),
  };
}
