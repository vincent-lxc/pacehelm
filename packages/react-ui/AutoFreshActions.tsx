import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { undoAutoFresh } from "./api";
import { FeatureEvalTrigger } from "./FeatureEvalTrigger";
import { tLifecycle, useLifecycleLocale } from "./i18n";
import { setThreadLifecycleSnapshot, useThreadLifecycle } from "./state";

export function AutoFreshActions({
  botId,
  threadId,
  messageId,
}: {
  botId: string;
  threadId: string;
  messageId: string;
}) {
  useLifecycleLocale();
  const snapshot = useThreadLifecycle(threadId);
  const [busy, setBusy] = useState(false);

  const latest = snapshot?.autoFresh ?? null;
  const meta =
    latest?.dividerMessageId === messageId
      ? latest
      : (snapshot?.autoFreshHistory?.find((item) => item.dividerMessageId === messageId) ?? null);
  if (!meta) return null;

  const canUndo = latest?.dividerMessageId === messageId && !meta.undone;

  const handleUndo = async () => {
    if (busy || !canUndo) return;
    setBusy(true);
    try {
      const res = await undoAutoFresh(botId, threadId);
      if (res?.snapshot) setThreadLifecycleSnapshot(res.snapshot);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="auto-fresh-actions"
      className="mt-1 flex flex-wrap items-center justify-center gap-2 text-[11px] text-ink-secondary"
    >
      {meta.undone ? (
        <span data-testid="auto-fresh-undone">{tLifecycle("autoFresh.undone")}</span>
      ) : (
        <>
          <span>{tLifecycle("autoFresh.banner")}</span>
          {canUndo && (
            <button
              type="button"
              disabled={busy}
              onClick={handleUndo}
              data-testid="auto-fresh-undo-btn"
              className="inline-flex items-center gap-1 font-medium text-accent hover:underline disabled:opacity-50"
            >
              <RotateCcw size={11} />
              <span>{tLifecycle("autoFresh.undo")}</span>
            </button>
          )}
        </>
      )}
      <FeatureEvalTrigger
        featureKey="session-lifecycle"
        targetKind="auto_fresh"
        botId={botId}
        threadId={threadId}
        messageId={messageId}
      />
    </div>
  );
}
