import type { EventBus } from "../events/EventBus";
import type { AgentEvent, AgentEventPriority } from "../events/EventTypes";

const MAX_DEDUPLICATED_EVENTS = 512;

function logicalExecutionKey(event: AgentEvent): string | null {
  const completion = event.metadata?.completion;
  const record = completion && typeof completion === "object" && !Array.isArray(completion)
    ? completion as Record<string, unknown>
    : undefined;
  const requestId = typeof record?.requestId === "string" ? record.requestId : undefined;
  const taskId = typeof record?.taskId === "string" ? record.taskId : event.taskId;
  const sessionId = typeof record?.sessionId === "string" ? record.sessionId : event.sessionId;
  const executionId = requestId ?? taskId ?? sessionId;
  if (!executionId) return null;
  return [event.source.type, event.source.id ?? event.source.name, executionId, event.type].join("\u0000");
}

export interface NotificationManagerOptions {
  dispatch: (event: AgentEvent) => void | Promise<void>;
}

/**
 * Phase-one notification policy: only terminal task completion events are
 * dispatched. Queueing, merging, persistence, and lower-priority policies are
 * intentionally left for later phases.
 */
export class NotificationManager {
  private readonly seenEventIds = new Map<string, number>();
  private readonly seenLogicalExecutions = new Map<string, number>();
  private readonly unsubscribe: () => void;

  constructor(private readonly eventBus: EventBus, private readonly options: NotificationManagerOptions) {
    this.unsubscribe = eventBus.subscribe((event) => this.handleEvent(event));
  }

  handleEvent(event: AgentEvent): void {
    if (!this.shouldNotify(event)) {
      console.info(`[NotificationManager] not-notified type=${event.type} id=${event.id}`);
      return;
    }
    if (!this.deduplicate(event)) {
      console.info(`[NotificationManager] deduplicated type=${event.type} id=${event.id}`);
      return;
    }
    console.info(`[NotificationManager] dispatching type=${event.type} status=${event.status} priority=${event.priority} id=${event.id}`);
    this.dispatch(this.merge(event));
  }

  shouldNotify(event: AgentEvent): boolean {
    return event.type === "task.completed"
      || event.type === "task.failed"
      || event.type === "task.waiting"
      || event.type === "task.input_required";
  }

  deduplicate(event: AgentEvent): boolean {
    if (this.seenEventIds.has(event.id)) return false;
    const executionKey = logicalExecutionKey(event);
    if (executionKey && this.seenLogicalExecutions.has(executionKey)) return false;
    this.seenEventIds.set(event.id, event.createdAt);
    if (executionKey) this.seenLogicalExecutions.set(executionKey, event.createdAt);
    while (this.seenEventIds.size > MAX_DEDUPLICATED_EVENTS) {
      const oldestId = this.seenEventIds.keys().next().value;
      if (typeof oldestId !== "string") break;
      this.seenEventIds.delete(oldestId);
    }
    while (this.seenLogicalExecutions.size > MAX_DEDUPLICATED_EVENTS) {
      const oldestKey = this.seenLogicalExecutions.keys().next().value;
      if (typeof oldestKey !== "string") break;
      this.seenLogicalExecutions.delete(oldestKey);
    }
    return true;
  }

  merge(event: AgentEvent): AgentEvent {
    return event;
  }

  getPriority(event: AgentEvent): AgentEventPriority {
    return event.priority;
  }

  dispatch(event: AgentEvent): void {
    try {
      const result = this.options.dispatch(event);
      if (result && typeof result.then === "function") {
        void result.catch((error) => {
          console.warn("[NotificationManager] dispatch failed.", error);
        });
      }
    } catch (error) {
      console.warn("[NotificationManager] dispatch failed.", error);
    }
  }

  dispose(): void {
    this.unsubscribe();
    this.seenEventIds.clear();
    this.seenLogicalExecutions.clear();
  }
}
