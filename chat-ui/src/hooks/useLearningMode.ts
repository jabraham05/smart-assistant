import { useCallback, useEffect, useState } from "react";
import type { LearningModeState } from "@/lib/event-bus-client";

// Backs ChatWindow's header toggle (see docs/learning-mode.md) - a direct
// UI control for the same on/off switch the learning_mode_control chat tool
// flips, so turning it on/off doesn't depend on the classifier routing
// phrasing correctly every time.
export function useLearningMode(sessionId: string) {
  const [enabled, setEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/learning-mode", { cache: "no-store" });
      if (!res.ok) return;
      const state: LearningModeState = await res.json();
      setEnabled(state.enabled);
    } catch {
      // Best-effort status poll - leave the last known value rather than
      // flashing an error state over a transient fetch failure.
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const toggle = useCallback(
    async (next: boolean) => {
      setIsLoading(true);
      setError(undefined);
      try {
        const res = await fetch("/api/learning-mode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next, sessionId }),
        });
        if (!res.ok) {
          setError("Couldn't reach event-bus.");
          return;
        }
        const state: LearningModeState = await res.json();
        setEnabled(state.enabled);
      } catch {
        setError("Couldn't reach event-bus.");
      } finally {
        setIsLoading(false);
      }
    },
    [sessionId],
  );

  return { enabled, isLoading, error, toggle };
}
