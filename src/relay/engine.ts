import { getEnv } from '../config/env.js';
import logger from '../config/logger.js';
import {
  getGroupName,
  listEnabledRulesForSource,
  touchFriendActivity,
  touchGroupActivity,
} from '../db/rules.js';
import { claimProcessedMessage } from '../db/processed.js';
import {
  claimNextJob,
  enqueueForwardJobs,
  markJobDone,
  markJobFailedOrRetry,
  type ForwardJobPayload,
} from '../db/jobs.js';
import {
  resolveSignalQuote,
  upsertSignalOrder,
} from '../db/signal-orders.js';
import {
  insertSignalEvent,
  updateSignalEventDestMessage,
} from '../db/signal-events.js';
import { canRelay, findTenantById, getSession, type Tenant } from '../db/tenants.js';
import { getTenantTelegram } from '../db/tenant-telegram.js';
import type { NormalizedGroupMessage } from './normalize.js';
import { resolveDestinations } from './match.js';
import {
  clipStylesToText,
  type ForwardMention,
  type ForwardStyle,
} from './styles.js';
import { sessionManager } from '../personal/manager.js';
import { reformatSignalMessage } from './reformat-signal.js';
import { parseSignalMeta, type SignalMeta } from './signal-meta.js';
import { isTelegramDest, parseTelegramDest, telegramDestKey } from '../telegram/dest.js';
import { sendPayloadToTelegramTopic } from '../telegram/send.js';
import {
  findTopicById,
  isCatchAllInboxTopic,
  isDmInboxTopic,
  isGroupInboxTopic,
  setThreadKind,
} from '../db/telegram-topics.js';
import { upsertMessageLink } from '../db/message-links.js';

let drainTimer: ReturnType<typeof setInterval> | null = null;
let draining = false;

export async function handleGroupInbound(
  tenant: Tenant,
  msg: NormalizedGroupMessage,
): Promise<void> {
  const fresh = findTenantById(tenant.id);
  const session = getSession(tenant.id);
  if (!fresh || !canRelay(fresh, session)) {
    return;
  }

  if (!claimProcessedMessage(tenant.id, msg.messageId)) {
    return;
  }

  if (msg.threadKind === 'user') {
    touchFriendActivity(tenant.id, msg.groupId, Date.now(), msg.senderName);
  } else {
    touchGroupActivity(tenant.id, msg.groupId, Date.now(), undefined);
  }

  const rules = listEnabledRulesForSource(tenant.id, msg.groupId);
  if (rules.length === 0) {
    // 1-1 chưa /useradd → DM Inbox; group chưa luật → Group Inbox
    if (msg.threadKind === 'user' && enqueueDmInbox(tenant, msg)) {
      return;
    }
    if (msg.threadKind !== 'user' && enqueueGroupInbox(tenant, msg)) {
      return;
    }
    logger.debug(
      {
        tenantId: tenant.id,
        threadId: msg.groupId,
        threadKind: msg.threadKind,
        sender: msg.senderName ?? msg.senderId,
      },
      'Inbound — no enabled rule for this source',
    );
    return;
  }

  // Backfill thread_kind cho topic cũ (vd. /useradd trước khi hỗ trợ 1-1)
  if (msg.threadKind === 'user') {
    for (const rule of rules) {
      for (const dest of rule.targets) {
        const topicId = parseTelegramDest(dest);
        if (topicId == null) continue;
        const topic = findTopicById(topicId);
        if (topic && topic.threadKind !== 'user') {
          setThreadKind(topicId, 'user');
        }
      }
    }
  }

  const matched = resolveDestinations(rules, msg.groupId, msg.text);
  if (matched.length === 0) {
    logger.debug(
      { tenantId: tenant.id, groupId: msg.groupId, filter: 'no match' },
      'Group inbound — rules present but filter skipped',
    );
    return;
  }

  const destSet = new Set<string>();
  for (const m of matched) {
    for (const d of m.destGroupIds) destSet.add(d);
  }

  const body = formatForwardBody(msg);
  const signal = parseSignalMeta(msg.text ?? '') ?? parseSignalMeta(body.text);
  const hasImages = msg.images.length > 0;
  // Có styles RTF → bắt buộc sendMessage+styles (forwardMessage của zca-js mất format)
  // Native forward chỉ khi text thuần không style; tin đã reformat / cần quote phải sendText
  const needsSignalReply = !!signal;
  const preferNativeForward =
    !body.reformatted &&
    !needsSignalReply &&
    !hasImages &&
    !!body.text.trim() &&
    body.styles.length === 0;

  if (body.styles.length > 0) {
    logger.info(
      {
        tenantId: tenant.id,
        messageId: msg.messageId,
        styles: body.styles.length,
      },
      'Inbound RTF/styles — sẽ gửi lại bằng sendMessage+styles',
    );
  }

  const items: ForwardJobPayload[] = [...destSet].map((destGroupId) => {
    const signalStore = buildSignalStore(signal);
    const signalQuote =
      signal && signal.quotePrefer.length > 0
        ? {
            prefer: signal.quotePrefer,
            pendingKey: signal.pendingKey,
            filledKey: signal.filledKey,
          }
        : undefined;

    const topicId = parseTelegramDest(destGroupId);
    const isTg = topicId != null;
    const topic = isTg ? findTopicById(topicId) : null;

    return {
      sourceGroupId: msg.groupId,
      destGroupId,
      destType: isTg ? ('telegram' as const) : ('zalo' as const),
      telegramTopicId: topicId ?? undefined,
      telegramChatId: topic?.telegramChatId,
      text: body.text,
      rawText: msg.text ?? '',
      reformatted: body.reformatted,
      images: hasImages ? msg.images : undefined,
      styles: body.styles.length > 0 ? body.styles : undefined,
      mentions: body.mentions,
      sourceMessageId: msg.messageId,
      sourceTs: msg.ts,
      preferNativeForward: isTg ? false : preferNativeForward,
      senderName: msg.senderName,
      isSelf: msg.isSelf,
      threadKind: msg.threadKind,
      signalQuote: isTg ? undefined : signalQuote,
      signalStore: isTg ? undefined : signalStore,
      signalMeta: signal,
    };
  });

  // Lưu sớm để backtest kể cả khi job gửi lỗi / retry
  for (const item of items) {
    try {
      insertSignalEvent({
        tenantId: tenant.id,
        sourceGroupId: item.sourceGroupId,
        sourceMessageId: item.sourceMessageId,
        sourceTs: item.sourceTs,
        destGroupId: item.destGroupId,
        senderName: item.senderName,
        rawText: item.rawText ?? item.text ?? '',
        forwardedText: item.text ?? '',
        reformatted: !!item.reformatted,
        signal: item.signalMeta ?? null,
      });
    } catch (err) {
      logger.warn({ err, messageId: item.sourceMessageId }, 'insertSignalEvent failed');
    }
  }

  enqueueForwardJobs(tenant.id, items);
  logger.info(
    {
      tenantId: tenant.id,
      source: msg.groupId,
      dests: items.length,
      messageId: msg.messageId,
      sender: msg.senderName ?? msg.senderId,
      isSelf: msg.isSelf,
      styles: body.styles?.length ?? 0,
      preferNativeForward,
      reformatted: body.reformatted,
      signalKind: signal?.kind,
      willQuote: !!signal && signal.quotePrefer.length > 0,
    },
    'Enqueued forward jobs',
  );
}

/** Gom tin 1-1 chưa map vào topic DM Inbox. Trả true nếu đã enqueue. */
function enqueueDmInbox(tenant: Tenant, msg: NormalizedGroupMessage): boolean {
  const cfg = getTenantTelegram(tenant.id);
  if (!cfg?.dmInboxEnabled || !cfg.dmInboxTopicId) return false;
  const topic = findTopicById(cfg.dmInboxTopicId);
  if (!topic || topic.topicMissing || !isDmInboxTopic(topic)) return false;

  const userId = msg.groupId;
  const display =
    (msg.isSelf ? 'Bạn' : msg.senderName?.trim()) || userId;
  const label = msg.isSelf ? `Bạn → ${userId}` : `${display} · ${userId}`;

  const body = formatForwardBody(msg);
  const hasImages = msg.images.length > 0;
  const item: ForwardJobPayload = {
    sourceGroupId: userId,
    destGroupId: telegramDestKey(topic.telegramTopicId),
    destType: 'telegram',
    telegramTopicId: topic.telegramTopicId,
    telegramChatId: topic.telegramChatId,
    text: body.text,
    rawText: msg.text ?? '',
    reformatted: body.reformatted,
    images: hasImages ? msg.images : undefined,
    styles: body.styles.length > 0 ? body.styles : undefined,
    mentions: body.mentions,
    sourceMessageId: msg.messageId,
    sourceTs: msg.ts,
    preferNativeForward: false,
    senderName: label,
    isSelf: msg.isSelf,
    threadKind: 'user',
  };

  enqueueForwardJobs(tenant.id, [item]);
  logger.info(
    {
      tenantId: tenant.id,
      userId,
      topicId: topic.telegramTopicId,
      messageId: msg.messageId,
      sender: display,
    },
    'Enqueued 1-1 → DM Inbox',
  );
  return true;
}

/** Gom tin group chưa có luật vào Group Inbox. Trả true nếu đã enqueue. */
function enqueueGroupInbox(
  tenant: Tenant,
  msg: NormalizedGroupMessage,
): boolean {
  const cfg = getTenantTelegram(tenant.id);
  if (!cfg?.groupInboxEnabled || !cfg.groupInboxTopicId) return false;
  const topic = findTopicById(cfg.groupInboxTopicId);
  if (!topic || topic.topicMissing || !isGroupInboxTopic(topic)) return false;

  const groupId = msg.groupId;
  const groupName = getGroupName(tenant.id, groupId)?.trim() || groupId;
  const who = msg.isSelf
    ? 'Bạn'
    : msg.senderName?.trim() || msg.senderId || '?';
  const label = `${groupName} · ${who}`;

  const body = formatForwardBody(msg);
  const hasImages = msg.images.length > 0;
  const item: ForwardJobPayload = {
    sourceGroupId: groupId,
    destGroupId: telegramDestKey(topic.telegramTopicId),
    destType: 'telegram',
    telegramTopicId: topic.telegramTopicId,
    telegramChatId: topic.telegramChatId,
    text: body.text,
    rawText: msg.text ?? '',
    reformatted: body.reformatted,
    images: hasImages ? msg.images : undefined,
    styles: body.styles.length > 0 ? body.styles : undefined,
    mentions: body.mentions,
    sourceMessageId: msg.messageId,
    sourceTs: msg.ts,
    preferNativeForward: false,
    senderName: label,
    isSelf: msg.isSelf,
    threadKind: 'group',
  };

  enqueueForwardJobs(tenant.id, [item]);
  logger.info(
    {
      tenantId: tenant.id,
      groupId,
      topicId: topic.telegramTopicId,
      messageId: msg.messageId,
      sender: who,
    },
    'Enqueued group → Group Inbox',
  );
  return true;
}

function buildSignalStore(
  signal: SignalMeta | null,
): ForwardJobPayload['signalStore'] {
  if (!signal?.storeAs) return undefined;
  if (signal.storeAs === 'pending') {
    return {
      kind: 'pending',
      orderKey: signal.pendingKey,
      signalKind: signal.kind,
    };
  }
  if (signal.storeAs === 'filled' && signal.filledKey) {
    return {
      kind: 'filled',
      orderKey: signal.filledKey,
      signalKind: signal.kind,
    };
  }
  return undefined;
}

/** Copy nội dung gốc; nếu bật REFORMAT_SIGNALS và khớp mẫu → đổi sang format mới. */
function formatForwardBody(msg: NormalizedGroupMessage): {
  text: string;
  styles: ForwardStyle[];
  mentions?: ForwardMention[];
  reformatted: boolean;
} {
  const original = msg.text ?? '';
  if (getEnv().REFORMAT_SIGNALS) {
    const reformatted = reformatSignalMessage(original);
    if (reformatted) {
      return {
        text: reformatted,
        styles: [],
        mentions: undefined,
        reformatted: true,
      };
    }
  }
  const styles = clipStylesToText(msg.styles ?? [], original);
  const mentions = msg.mentions ?? [];
  return {
    text: original,
    styles,
    mentions: mentions.length > 0 ? mentions : undefined,
    reformatted: false,
  };
}

async function processOneJob(): Promise<boolean> {
  const job = claimNextJob();
  if (!job) return false;

  const tenant = findTenantById(job.tenantId);
  const session = getSession(job.tenantId);
  if (!tenant || !canRelay(tenant, session)) {
    markJobFailedOrRetry(job.id, 'Tenant not relayable');
    return true;
  }

  try {
    const { payload } = job;
    const destType =
      payload.destType ??
      (isTelegramDest(payload.destGroupId) ? 'telegram' : 'zalo');

    if (destType === 'telegram') {
      const topicId =
        payload.telegramTopicId ?? parseTelegramDest(payload.destGroupId);
      if (!topicId) {
        throw new Error(`Invalid telegram dest: ${payload.destGroupId}`);
      }
      const topicMeta = findTopicById(topicId);
      const toInbox = topicMeta ? isCatchAllInboxTopic(topicMeta) : false;
      const tgMsgId = await sendPayloadToTelegramTopic({
        topicId,
        chatId: payload.telegramChatId,
        text: payload.text,
        styles: payload.styles,
        images: payload.images,
        // Topic riêng 1-1: chỉ prefix "Bạn:".
        // Inbox gom nhiều nguồn → hiện tên + id để /watch|/useradd.
        senderName: toInbox
          ? payload.senderName ?? payload.sourceGroupId
          : payload.threadKind === 'user'
            ? undefined
            : payload.senderName,
        isSelf: payload.isSelf,
        inboxUserId: toInbox ? payload.sourceGroupId : undefined,
      });
      if (tgMsgId != null && payload.sourceMessageId) {
        const topic = findTopicById(topicId);
        const chatId =
          payload.telegramChatId ?? topic?.telegramChatId ?? '';
        if (chatId) {
          try {
            upsertMessageLink({
              tenantId: job.tenantId,
              direction: 'z2t',
              zaloMsgId: payload.sourceMessageId,
              zaloUidFrom: undefined,
              zaloThreadId: payload.sourceGroupId,
              threadKind: payload.threadKind ?? topic?.threadKind ?? 'group',
              telegramChatId: chatId,
              telegramMessageId: tgMsgId,
              telegramTopicId: topicId,
              bodyText: payload.text,
            });
          } catch (err) {
            logger.warn({ err, topicId }, 'upsertMessageLink z2t failed');
          }
        }
      }
      markJobDone(job.id);
      return true;
    }

    const adapter = sessionManager.getAdapter(job.tenantId);
    if (!adapter) {
      markJobFailedOrRetry(job.id, 'Session not running');
      return true;
    }

    if (payload.images && payload.images.length > 0) {
      await adapter.sendImages(
        payload.destGroupId,
        payload.images,
        payload.text ?? '',
      );
    } else if (payload.text) {
      let sent = false;
      let sentMeta: { messageId: string; cliMsgId: string; ts: string } | null =
        null;

      const quote = payload.signalQuote
        ? resolveSignalQuote(
            job.tenantId,
            payload.destGroupId,
            payload.signalQuote.prefer,
            {
              pendingKey: payload.signalQuote.pendingKey,
              filledKey: payload.signalQuote.filledKey,
            },
          )
        : null;

      // Có quote → luôn sendMessage (native forward không reply được)
      if (payload.preferNativeForward && !quote) {
        try {
          const tsRaw = payload.sourceTs ?? Date.now();
          const ts = tsRaw < 1e12 ? tsRaw * 1000 : tsRaw;
          const r = await adapter.forwardNative(payload.destGroupId, payload.text, {
            id: payload.sourceMessageId,
            ts,
          });
          sent = true;
          sentMeta = {
            messageId: r.messageId,
            cliMsgId: '',
            ts: String(Date.now()),
          };
          logger.info(
            { jobId: job.id, dest: payload.destGroupId },
            'Forwarded via native forwardMessage',
          );
        } catch (err) {
          logger.warn(
            { err, jobId: job.id },
            'native forwardMessage failed — fallback sendMessage',
          );
        }
      }
      if (!sent) {
        try {
          const r = await adapter.sendText(payload.destGroupId, payload.text, {
            styles: payload.styles,
            mentions: payload.mentions,
            quote: quote ?? undefined,
          });
          sentMeta = r;
          logger.info(
            {
              jobId: job.id,
              dest: payload.destGroupId,
              quoted: !!quote,
              quoteMsgId: quote?.msgId,
            },
            'Forwarded via sendMessage',
          );
        } catch (err) {
          if (!quote) throw err;
          logger.warn(
            { err, jobId: job.id },
            'sendMessage with quote failed — retry without quote',
          );
          const r = await adapter.sendText(payload.destGroupId, payload.text, {
            styles: payload.styles,
            mentions: payload.mentions,
          });
          sentMeta = r;
        }
      }

      if (sentMeta && sentMeta.messageId !== 'ok') {
        try {
          updateSignalEventDestMessage(
            job.tenantId,
            payload.sourceMessageId,
            payload.destGroupId,
            sentMeta.messageId,
          );
        } catch (err) {
          logger.warn({ err, jobId: job.id }, 'updateSignalEventDestMessage failed');
        }

        if (payload.signalStore) {
          upsertSignalOrder({
            tenantId: job.tenantId,
            destGroupId: payload.destGroupId,
            orderKey: payload.signalStore.orderKey,
            kind: payload.signalStore.kind,
            msgId: sentMeta.messageId,
            cliMsgId: sentMeta.cliMsgId,
            uidFrom: adapter.getOwnId(),
            content: (payload.text ?? '').split('\n')[0]?.slice(0, 200) ?? '',
            ts: sentMeta.ts,
          });
          logger.info(
            {
              jobId: job.id,
              orderKey: payload.signalStore.orderKey,
              kind: payload.signalStore.kind,
              msgId: sentMeta.messageId,
            },
            'Stored signal order anchor for replies',
          );
        }
      }
    }
    markJobDone(job.id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, jobId: job.id }, 'Forward job failed');
    markJobFailedOrRetry(job.id, message);
  }
  return true;
}

export async function drainJobs(max = 20): Promise<number> {
  if (draining) return 0;
  draining = true;
  let n = 0;
  try {
    while (n < max) {
      const did = await processOneJob();
      if (!did) break;
      n += 1;
    }
  } finally {
    draining = false;
  }
  return n;
}

export function startJobWorker(intervalMs = 500): void {
  if (drainTimer) return;
  drainTimer = setInterval(() => {
    void drainJobs().catch((err) => logger.error({ err }, 'drainJobs error'));
  }, intervalMs);
  // unref so tests/process can exit
  if (typeof drainTimer === 'object' && 'unref' in drainTimer) {
    drainTimer.unref();
  }
}

export function stopJobWorker(): void {
  if (drainTimer) {
    clearInterval(drainTimer);
    drainTimer = null;
  }
}
