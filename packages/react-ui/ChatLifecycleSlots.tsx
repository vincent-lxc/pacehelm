import { AutoFreshActions } from "./AutoFreshActions";
import { ClarifyingBadge } from "./ClarifyingBadge";
import { FeatureEvalModalHost } from "./FeatureEvalModal";
import { FeatureEvalTrigger } from "./FeatureEvalTrigger";
import { IsolatedTaskCard } from "./IsolatedTaskCard";
import { useBotLifecycleEnabled } from "./state";

export function LifecycleCompactionExtras({
  botId,
  threadId,
  messageId,
  fresh,
}: {
  botId: string;
  threadId: string;
  messageId: string;
  fresh?: boolean;
}) {
  const { enabled } = useBotLifecycleEnabled(botId, threadId, { hydrate: !fresh });
  if (fresh) {
    return <AutoFreshActions botId={botId} threadId={threadId} messageId={messageId} />;
  }
  if (!enabled) {
    return null;
  }
  return (
    <div className="mt-1 flex justify-start">
      <FeatureEvalTrigger featureKey="session-lifecycle" targetKind="warm_compact" botId={botId} threadId={threadId} />
    </div>
  );
}

export function LifecycleComposerDock({
  botId,
  threadId,
  canWrite = true,
}: {
  botId: string;
  threadId: string;
  canWrite?: boolean;
}) {
  return (
    <>
      {canWrite && (
        <div className="pointer-events-auto mx-auto w-full max-w-[var(--chat-column-max,760px)] px-3">
          <IsolatedTaskCard botId={botId} threadId={threadId} />
          <ClarifyingBadge botId={botId} threadId={threadId} />
        </div>
      )}
      <FeatureEvalModalHost />
    </>
  );
}
