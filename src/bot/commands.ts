import {
  isTelegramEnabled,
  parseIdList,
  verifyAdminSetupPassword,
} from '../config/env.js';
import logger from '../config/logger.js';
import { addAdmin, isAdmin } from '../db/admins.js';
import {
  createOrGetPending,
  findTenantByBotUserId,
  getSession,
  setRelayEnabled,
  upsertSession,
  type Tenant,
} from '../db/tenants.js';
import {
  addKeywords,
  deleteRule,
  getGroupName,
  getRule,
  listGroupCache,
  listRules,
  setRuleEnabled,
} from '../db/rules.js';
import { findTopicById, listTopicsByTenant } from '../db/telegram-topics.js';
import {
  bindTenantForum,
  getTenantTelegram,
  setDmInbox,
  setGroupInbox,
  setTenantTelegramAdmins,
  unbindTenantForum,
} from '../db/tenant-telegram.js';
import { MAX_QR_SENDS, startQrLogin, stopQrLogin } from '../personal/login-qr.js';
import { formatRelativeTime } from '../personal/adapter.js';
import { sessionManager } from '../personal/manager.js';
import { detectSimpleCycles } from '../relay/match.js';
import { getTelegramApi, verifyTelegramConfig, verifyTelegramForum } from '../telegram/client.js';
import {
  updateRuleWithTelegram,
  upsertRuleWithTelegram,
} from '../telegram/resolve-targets.js';
import { isTelegramDest, parseTelegramDest } from '../telegram/dest.js';
import {
  backfillTopicHistory,
  HISTORY_DEFAULT_LIMIT,
} from '../telegram/history.js';
import {
  ensureDmInboxTopic,
  ensureGroupInboxTopic,
} from '../telegram/topics.js';
import type { ZaloBotControl, BotInbound } from './adapter.js';
import { handleAdminCommand, resolveTenantRef } from './admin.js';
import {
  clearConversation,
  getConversation,
  handleConversationReply,
} from './flows.js';
import { ADD_RULE_HELP, ADMIN_HELP, USER_HELP } from './help.js';
import { formatGroupLabel, formatGroupList } from './format-group.js';
import {
  ADDRULE_USAGE,
  RULES_SET_USAGE,
  parseAddRuleCommand,
  parseSetRuleArgs,
} from './parse-addrule.js';
import { ADDTG_USAGE, parseAddTgCommand } from './parse-addtg.js';
import { inboxUsage, parseInboxCommand } from './parse-inbox.js';

async function ensureGroupNames(tenantId: number, groupIds: string[]): Promise<void> {
  const missing = groupIds.filter(
    (id) => !isTelegramDest(id) && !getGroupName(tenantId, id),
  );
  if (missing.length === 0) return;
  if (!sessionManager.isRunning(tenantId)) return;
  try {
    await sessionManager.refreshGroups(tenantId);
  } catch (err) {
    logger.warn({ err, tenantId }, 'refreshGroups for rule labels failed');
  }
}

function requireApproved(zaloUserId: string) {
  const tenant = findTenantByBotUserId(zaloUserId);
  if (!tenant) return { ok: false as const, reason: 'Chưa đăng ký. Gõ /start' };
  if (tenant.status === 'pending') {
    return { ok: false as const, reason: 'Đang chờ admin duyệt.' };
  }
  if (tenant.status === 'rejected') {
    return { ok: false as const, reason: 'Đăng ký bị từ chối.' };
  }
  if (tenant.status === 'suspended') {
    return { ok: false as const, reason: 'Tài khoản bị tạm khóa.' };
  }
  return { ok: true as const, tenant };
}

export function wireBotCommands(bot: ZaloBotControl): void {
  bot.onInbound(async (msg) => {
    try {
      await handleInbound(bot, msg);
    } catch (err) {
      logger.error({ err, user: msg.zaloUserId }, 'Command handler failed');
      try {
        await bot.sendText(
          msg.zaloUserId,
          `Lỗi: ${err instanceof Error ? err.message : String(err)}`,
        );
      } catch {
        // ignore
      }
    }
  });
}

/** Lệnh không cho chạy qua /as (đăng ký / claim admin…). */
const AS_BLOCKED = new Set([
  '/start',
  '/register',
  '/iamadmin',
  '/adminpass',
  '/whoami',
  '/myid',
  '/approve',
  '/reject',
  '/pending',
  '/users',
  '/suspend',
  '/unsuspend',
  '/admins',
  '/revokeadmin',
  '/adminhelp',
  '/as',
  '/sudo',
]);

/**
 * Admin tắt tắt: `/tgbind 3 -100…` → tenant #3 + lệnh `/tgbind -100…`.
 * Chỉ áp dụng lệnh tg* có arg đầu là tenant id (không phải forum -100…).
 */
function tryParseAdminTenantArg(
  text: string,
): { tenant: Tenant; commandText: string } | null {
  const m = text.match(
    /^\/(tgbind|tgadmins|tgunbind|tgstatus)(?:@\w+)?(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/i,
  );
  if (!m) return null;
  const cmd = m[1]!.toLowerCase();
  const arg1 = m[2];
  const rest = (m[3] ?? '').trim();
  if (!arg1) return null;

  // Forum id luôn -100… hoặc số dài — tenant id thường nhỏ
  if (cmd === 'tgbind') {
    if (/^-100/.test(arg1) || (arg1.length > 12 && /^-?\d+$/.test(arg1))) {
      return null; // arg1 là forum id của chính admin
    }
    if (!rest) return null;
    const tenant = resolveTenantRef(arg1);
    if (!tenant) return null;
    return { tenant, commandText: `/tgbind ${rest}` };
  }

  if (cmd === 'tgadmins') {
    // /tgadmins 3 111,222  hoặc /tgadmins 111,222 (của mình)
    if (!rest) return null;
    const tenant = resolveTenantRef(arg1);
    if (!tenant) return null;
    // Nếu arg1 trông như list telegram ids (có dấu phẩy) → không phải tenant
    if (arg1.includes(',')) return null;
    return { tenant, commandText: `/tgadmins ${rest}` };
  }

  if (cmd === 'tgunbind' || cmd === 'tgstatus') {
    // /tgunbind 3 · /tgstatus 3 — không còn arg
    if (rest) return null;
    const tenant = resolveTenantRef(arg1);
    if (!tenant) return null;
    return { tenant, commandText: `/${cmd}` };
  }

  return null;
}

async function handleInbound(bot: ZaloBotControl, msg: BotInbound): Promise<void> {
  let text = msg.text.trim();
  const zaloUserId = msg.zaloUserId;
  let lower = text.toLowerCase();
  /** Admin đang thao tác thay tenant khác — reply vẫn về chat admin. */
  let proxyTenant: Tenant | null = null;

  // /as <tenant> <lệnh> — admin chạy lệnh như user đó
  if (isAdmin(zaloUserId)) {
    const asMatch = text.match(/^\/(?:as|sudo)\s+(\S+)\s+([\s\S]+)$/i);
    if (asMatch) {
      const ref = asMatch[1]!;
      let rest = asMatch[2]!.trim();
      if (!rest.startsWith('/')) rest = `/${rest}`;
      const cmdName = (rest.split(/\s+/)[0] ?? '').toLowerCase();
      if (AS_BLOCKED.has(cmdName)) {
        await bot.sendText(
          zaloUserId,
          `Không dùng ${cmdName} qua /as.\n` +
            'Ví dụ: /as 3 /tgbind -100… · /as 3 /status · /as 3 /login',
        );
        return;
      }
      const target = resolveTenantRef(ref);
      if (!target) {
        await bot.sendText(
          zaloUserId,
          `Không tìm thấy tenant «${ref}». Xem /users`,
        );
        return;
      }
      if (target.status === 'suspended') {
        await bot.sendText(
          zaloUserId,
          `#${target.id} đang suspended — /unsuspend ${target.id} rồi thử lại.`,
        );
        return;
      }
      if (target.status !== 'approved') {
        await bot.sendText(
          zaloUserId,
          `#${target.id} status=${target.status} — cần approved ( /approve ${target.id} ).`,
        );
        return;
      }
      proxyTenant = target;
      text = rest;
      lower = text.toLowerCase();
      await bot.sendText(
        zaloUserId,
        `→ #${target.id} ${target.displayName ?? ''} — \`${text}\``,
      );
    }
  }

  // Ai cũng xem được id của mình
  if (text === '/whoami' || text === '/myid') {
    await bot.sendText(
      zaloUserId,
      `Zalo user id của bạn (với bot):\n${zaloUserId}\n` +
        (msg.displayName ? `Tên: ${msg.displayName}\n` : '') +
        (isAdmin(zaloUserId)
          ? 'Bạn đang là admin.'
          : 'Chưa phải admin. Claim: /iamadmin <mật khẩu>'),
    );
    return;
  }

  // Claim admin bằng mật khẩu trong .env — không cần biết id trước
  if (text.startsWith('/iamadmin') || text.startsWith('/adminpass')) {
    const password = text.replace(/^\/(iamadmin|adminpass)\s*/i, '').trim();
    if (!password) {
      await bot.sendText(
        zaloUserId,
        'Dùng: /iamadmin <mật_khẩu>\nMật khẩu = ADMIN_SETUP_PASSWORD trong file .env trên server.',
      );
      return;
    }
    if (!verifyAdminSetupPassword(password)) {
      await bot.sendText(zaloUserId, 'Mật khẩu không đúng.');
      return;
    }
    const { created, admin } = addAdmin(zaloUserId, msg.displayName);
    await bot.sendText(
      zaloUserId,
      created
        ? `OK — bạn đã là admin.\nID đã lưu: ${admin.zaloBotUserId}\nGõ /adminhelp`
        : `Bạn đã là admin từ trước.\nID: ${admin.zaloBotUserId}\nGõ /adminhelp`,
    );
    return;
  }

  // Admin commands first
  if (await handleAdminCommand(bot, zaloUserId, text)) return;

  // Conversation wizard
  const tenantExisting = findTenantByBotUserId(zaloUserId);
  if (tenantExisting) {
    const conv = getConversation(zaloUserId);
    if (conv.state !== 'idle') {
      const handled = await handleConversationReply(bot, tenantExisting, text, conv);
      if (handled) return;
    }
  }

  if (
    text === '/start' ||
    lower === 'đăng ký' ||
    lower === 'dang ky' ||
    text === '/register'
  ) {
    const { tenant, created } = createOrGetPending(zaloUserId, msg.displayName);
    if (tenant.status === 'approved') {
      await bot.sendText(
        zaloUserId,
        `Bạn đã được duyệt (#${tenant.id}).\n/login → /groups → /addrule\n/help`,
      );
      return;
    }
    if (tenant.status === 'rejected') {
      await bot.sendText(zaloUserId, 'Đăng ký trước đó bị từ chối. Liên hệ admin.');
      return;
    }
    if (tenant.status === 'suspended') {
      await bot.sendText(zaloUserId, 'Tài khoản đang bị tạm khóa.');
      return;
    }
    await bot.sendText(
      zaloUserId,
      created
        ? `Đã đăng ký (#${tenant.id}). Chờ admin duyệt.\nGõ /status để kiểm tra.`
        : `Bạn đang chờ duyệt (#${tenant.id}).`,
    );
    if (created) {
      await bot.notifyAdmins(
        `User mới chờ duyệt:\n#${tenant.id} ${tenant.displayName ?? ''}\nbot_uid=${tenant.zaloBotUserId}\n→ /approve ${tenant.id}`,
      );
    }
    return;
  }

  if (text === '/help' || text.startsWith('/help ')) {
    const topic = text.slice('/help'.length).trim().toLowerCase();
    if (topic === 'addrule' || topic === 'rule' || topic === 'rules') {
      await bot.sendText(zaloUserId, ADD_RULE_HELP);
      return;
    }
    if (
      topic === 'addtg' ||
      topic === 'tg' ||
      topic === 'telegram' ||
      topic === 'watch' ||
      topic === 'preview' ||
      topic === 'mirror'
    ) {
      await bot.sendText(
        zaloUserId,
        ADDTG_USAGE +
          `\n\nGắn forum riêng:\n/tgbind <forum_id>\n/tgadmins <id1,id2>\n/tgunbind\n/tgstatus`,
      );
      return;
    }
    if (topic === 'inbox' || topic === 'dminbox') {
      await bot.sendText(zaloUserId, inboxUsage('dm'));
      return;
    }
    if (topic === 'ginbox' || topic === 'groupinbox') {
      await bot.sendText(zaloUserId, inboxUsage('group'));
      return;
    }
    let help = USER_HELP;
    if (isAdmin(zaloUserId)) help += `\n\n${ADMIN_HELP}`;
    await bot.sendText(zaloUserId, help);
    return;
  }

  if (text === '/cancel') {
    clearConversation(zaloUserId);
    await bot.sendText(zaloUserId, 'Đã về menu. /help');
    return;
  }

  if (text === '/status') {
    const tenant =
      proxyTenant ?? findTenantByBotUserId(zaloUserId);
    if (!tenant) {
      await bot.sendText(zaloUserId, 'Chưa đăng ký. Gõ /start');
      return;
    }
    const session = getSession(tenant.id);
    const rules = listRules(tenant.id);
    const tgTopics = listTopicsByTenant(tenant.id);
    const tgCfg = getTenantTelegram(tenant.id);
    await bot.sendText(
      zaloUserId,
      [
        proxyTenant ? `(admin thay #${tenant.id})` : null,
        `ID: #${tenant.id}`,
        `Trạng thái: ${tenant.status}`,
        `Relay: ${tenant.relayEnabled ? 'ON' : 'OFF'}`,
        `Session: ${session?.status ?? 'none'}`,
        `Zalo own id: ${session?.zaloOwnId ?? '-'}`,
        `Listener: ${sessionManager.isRunning(tenant.id) ? 'running' : 'stopped'}`,
        `Số luật: ${rules.length}`,
        `TG bot: ${isTelegramEnabled() ? 'ON' : 'OFF (thiếu TELEGRAM_BOT_TOKEN)'}`,
        `TG forum: ${tgCfg?.forumGroupId ?? '(chưa /tgbind)'}`,
        `TG topics: ${tgTopics.length}`,
        session?.lastError ? `Lỗi: ${session.lastError}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
    );
    return;
  }

  // --- commands requiring approved ---
  const gate = proxyTenant
    ? proxyTenant.status === 'approved'
      ? ({ ok: true as const, tenant: proxyTenant })
      : ({
          ok: false as const,
          reason: `#${proxyTenant.id} status=${proxyTenant.status}`,
        })
    : requireApproved(zaloUserId);
  if (
    text === '/login' ||
    text === '/stop' ||
    text === '/logout' ||
    text === '/groups' ||
    text === '/zalogroups' ||
    text === '/friends' ||
    text === '/zalofriends' ||
    text === '/chats' ||
    text.startsWith('/chats ') ||
    text === '/zalochats' ||
    text.startsWith('/zalochats ') ||
    text === '/addrule' ||
    text.startsWith('/addrule ') ||
    text === '/addtg' ||
    text.startsWith('/addtg ') ||
    text === '/watch' ||
    text.startsWith('/watch ') ||
    text === '/preview' ||
    text.startsWith('/preview ') ||
    text === '/mirror' ||
    text.startsWith('/mirror ') ||
    text === '/inbox' ||
    text.startsWith('/inbox ') ||
    text === '/ginbox' ||
    text.startsWith('/ginbox ') ||
    text === '/groupinbox' ||
    text.startsWith('/groupinbox ') ||
    text === '/tgstatus' ||
    text.startsWith('/tgstatus ') ||
    text === '/tgbind' ||
    text.startsWith('/tgbind ') ||
    text === '/tgunbind' ||
    text.startsWith('/tgunbind ') ||
    text === '/tgadmins' ||
    text.startsWith('/tgadmins ') ||
    text === '/rules' ||
    text.startsWith('/rules ') ||
    text === '/keywords' ||
    text.startsWith('/keywords ') ||
    text === '/pause' ||
    text === '/resume'
  ) {
    if (!gate.ok) {
      await bot.sendText(zaloUserId, gate.reason);
      return;
    }
  } else if (!gate.ok) {
    // Unknown command for non-approved
    if (text.startsWith('/')) {
      await bot.sendText(zaloUserId, `${gate.reason}\n/help`);
    }
    return;
  }

  if (!gate.ok) return;
  let tenant = gate.tenant;

  // Admin tắt tắt: /tgbind 3 -100… · /tgadmins 3 id · /tgunbind 3 · /tgstatus 3
  // (khi không đi qua /as)
  if (isAdmin(zaloUserId) && !proxyTenant) {
    const tgProxy = tryParseAdminTenantArg(text);
    if (tgProxy) {
      if (tgProxy.tenant.status !== 'approved') {
        await bot.sendText(
          zaloUserId,
          `#${tgProxy.tenant.id} status=${tgProxy.tenant.status} — cần approved.`,
        );
        return;
      }
      tenant = tgProxy.tenant;
      text = tgProxy.commandText;
      lower = text.toLowerCase();
      await bot.sendText(
        zaloUserId,
        `→ #${tenant.id} ${tenant.displayName ?? ''} — \`${text}\``,
      );
    }
  }

  if (text === '/stop') {
    const stopped = stopQrLogin(tenant.id);
    if (stopped) {
      upsertSession(tenant.id, {
        status: 'error',
        lastError: 'QR login stopped by /stop',
      });
      await bot.sendText(zaloUserId, 'Đã dừng login QR. Gõ /login khi sẵn sàng.');
    } else {
      await bot.sendText(zaloUserId, 'Không có phiên login QR đang chạy.');
    }
    return;
  }

  if (text === '/login') {
    upsertSession(tenant.id, { status: 'qr_pending', lastError: null });
    await bot.sendText(
      zaloUserId,
      'Đang tạo QR đăng nhập Zalo cá nhân...\nDùng nick phụ. Không mở Zalo Web song song.\nGõ /stop để tạm dừng.',
    );
    // Chạy nền — await loginQR sẽ chặn luôn poll loop → bot "chết", /stop không vào được.
    startQrLogin(tenant.id, {
      onQrReady: async (qrPath, attempt) => {
        const caption =
          attempt <= 1
            ? 'Quét QR bằng Zalo trên điện thoại.\n(/stop để dừng)'
            : `QR mới (${attempt}/${MAX_QR_SENDS}) — quét bằng Zalo trên điện thoại.\n(/stop để dừng)`;
        await bot.sendPhoto(zaloUserId, qrPath, caption);
      },
      onScanned: async (name) => {
        await bot.sendText(zaloUserId, `Đã quét (${name ?? 'ok'}) — đang xác nhận...`);
      },
      onExpired: async ({ willRetry, attempt, maxAttempts }) => {
        if (willRetry) {
          await bot.sendText(
            zaloUserId,
            `QR hết hạn — đang tạo mã mới (${attempt}/${maxAttempts})...\nGõ /stop để tạm dừng.`,
          );
          return;
        }
        upsertSession(tenant.id, {
          status: 'error',
          lastError: `QR expired after ${maxAttempts} sends`,
        });
        await bot.sendText(
          zaloUserId,
          `Đã gửi QR ${maxAttempts} lần mà chưa quét. Dừng lại — gõ /login khi sẵn sàng.`,
        );
      },
      onDeclined: async () => {
        upsertSession(tenant.id, { status: 'error', lastError: 'QR declined' });
        await bot.sendText(zaloUserId, 'Bạn đã từ chối QR. Gõ /login để thử lại.');
      },
      onSuccess: async (_session, path, ownId) => {
        upsertSession(tenant.id, {
          sessionPath: path,
          zaloOwnId: ownId,
          status: 'active',
          lastError: null,
        });
        await bot.sendText(
          zaloUserId,
          `Đăng nhập OK (own_id=${ownId}). Đang bật listener...`,
        );
        try {
          const fresh = findTenantByBotUserId(zaloUserId)!;
          await sessionManager.startTenant(fresh, path);
          if (!sessionManager.getAdapter(fresh.id)) {
            throw new Error('Listener không giữ được kết nối WS — thử /login lại');
          }
          try {
            const groups = await sessionManager.refreshGroups(fresh.id);
            await bot.sendText(
              zaloUserId,
              `Sẵn sàng. Có ${groups.length} group.\nGõ /groups rồi /addrule.`,
            );
          } catch (syncErr) {
            // Listener đã chạy — lỗi getAllGroups (114) không được coi là fail login
            logger.warn(
              { err: syncErr, tenantId: tenant.id },
              'refreshGroups after login failed (listener vẫn chạy)',
            );
            await bot.sendText(
              zaloUserId,
              `Sẵn sàng (listener đang chạy).\n` +
                `Đồng bộ danh sách group lỗi tạm: ${syncErr instanceof Error ? syncErr.message : syncErr}\n` +
                `Gõ /groups thử lại, hoặc dùng id group đã biết với /addrule.`,
            );
          }
        } catch (err) {
          upsertSession(tenant.id, {
            status: 'error',
            lastError: err instanceof Error ? err.message : String(err),
          });
          await bot.sendText(
            zaloUserId,
            `Login OK nhưng start listener lỗi: ${err instanceof Error ? err.message : err}`,
          );
        }
      },
      onError: async (err) => {
        upsertSession(tenant.id, {
          status: 'error',
          lastError: err instanceof Error ? err.message : String(err),
        });
        await bot.sendText(
          zaloUserId,
          `Login lỗi: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });
    return;
  }

  if (text === '/logout') {
    await sessionManager.logoutTenant(tenant.id);
    await bot.sendText(zaloUserId, 'Đã đăng xuất và dừng chuyển tiếp.');
    return;
  }

  // Alias giống tg-zalo: /zalochats, /zalogroups, /zalofriends
  if (
    text === '/groups' ||
    text === '/zalogroups' ||
    text === '/friends' ||
    text === '/zalofriends' ||
    text === '/chats' ||
    text.startsWith('/chats ') ||
    text === '/zalochats' ||
    text.startsWith('/zalochats ')
  ) {
    const session = getSession(tenant.id);
    if (session?.status !== 'active') {
      await bot.sendText(zaloUserId, 'Chưa login. Gõ /login');
      return;
    }

    const cmd = text.split(/\s+/)[0]!.toLowerCase();
    const arg = text.replace(/^\/\S+\s*/, '').trim().toLowerCase();

    let filter: 'user' | 'group' | 'all';
    if (
      cmd === '/groups' ||
      cmd === '/zalogroups' ||
      arg === 'group' ||
      arg === 'groups'
    ) {
      filter = 'group';
    } else if (
      cmd === '/friends' ||
      cmd === '/zalofriends' ||
      arg === 'user' ||
      arg === 'users' ||
      arg === '1-1'
    ) {
      filter = 'user';
    } else if (arg && arg !== 'all') {
      await bot.sendText(
        zaloUserId,
        'Format (giống tg-zalo):\n' +
          '/zalochats — tất cả\n' +
          '/zalochats user | /zalochats group\n' +
          '/zalogroups — chỉ group\n' +
          '/zalofriends — chỉ chat 1-1',
      );
      return;
    } else {
      filter = 'all';
    }

    const wantUser = filter === 'all' || filter === 'user';
    const wantGroup = filter === 'all' || filter === 'group';

    try {
      const lines: string[] = [];

      if (wantUser) {
        if (!sessionManager.isRunning(tenant.id)) {
          await bot.sendText(zaloUserId, 'Listener chưa chạy. /login hoặc /resume');
          return;
        }
        const friends = await sessionManager.refreshFriends(tenant.id);
        if (friends.length === 0) {
          lines.push('Chat 1-1: (trống)');
        } else {
          lines.push('Chat 1-1 / bạn bè (theo thời gian tin):');
          for (let i = 0; i < friends.length; i++) {
            const f = friends[i]!;
            const ago = formatRelativeTime(f.lastActiveAt);
            const pin = f.pinned ? '📌 ' : '';
            lines.push(
              `${i + 1}. ${pin}${f.name} — id=${f.userId}${ago ? ` · ${ago}` : ''}`,
            );
          }
        }
      }

      if (wantGroup) {
        if (lines.length) lines.push('');
        type GroupRow = {
          groupId: string;
          name: string | null;
          lastActiveAt?: number;
          pinned?: boolean;
        };
        let groupRows: GroupRow[] = [];
        if (sessionManager.isRunning(tenant.id)) {
          try {
            const live = await sessionManager.refreshGroups(tenant.id);
            groupRows = live.map((g) => ({
              groupId: g.groupId,
              name: g.name,
              lastActiveAt: g.lastActiveAt,
              pinned: g.pinned,
            }));
          } catch {
            groupRows = listGroupCache(tenant.id).map((g) => ({
              groupId: g.groupId,
              name: g.name,
              lastActiveAt: g.lastSeenAt > 0 ? g.lastSeenAt : undefined,
            }));
          }
        } else {
          groupRows = listGroupCache(tenant.id).map((g) => ({
            groupId: g.groupId,
            name: g.name,
            lastActiveAt: g.lastSeenAt > 0 ? g.lastSeenAt : undefined,
          }));
        }
        if (groupRows.length === 0) {
          lines.push('Group: (trống — nick đã vào group chưa?)');
        } else {
          lines.push('Group (theo thời gian tin):');
          for (let i = 0; i < groupRows.length; i++) {
            const g = groupRows[i]!;
            const ago = formatRelativeTime(g.lastActiveAt);
            const pin = g.pinned ? '📌 ' : '';
            lines.push(
              `${i + 1}. ${pin}${g.name ?? '?'} — id=${g.groupId}${ago ? ` · ${ago}` : ''}`,
            );
          }
        }
      }

      if (filter === 'group') {
        lines.push('', 'Chat 1-1: /zalofriends · tất cả: /zalochats');
      } else if (filter === 'user') {
        lines.push('', 'Group: /zalogroups · tất cả: /zalochats');
      }

      // sendText tự cắt ≤2000 ký tự — gửi 1 lần (hoặc nhiều chunk nội bộ)
      await bot.sendText(zaloUserId, lines.join('\n'));
    } catch (err) {
      await bot.sendText(
        zaloUserId,
        `Lỗi: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  if (text === '/tgbind' || text.startsWith('/tgbind ')) {
    if (!isTelegramEnabled()) {
      await bot.sendText(
        zaloUserId,
        'Server chưa có TELEGRAM_BOT_TOKEN — liên hệ admin.',
      );
      return;
    }
    const forumId = text.replace(/^\/tgbind\s*/i, '').trim();
    if (!forumId) {
      await bot.sendText(
        zaloUserId,
        'Format: /tgbind <forum_group_id>\n' +
          '1) Add bot Telegram vào forum (bật Topics, quyền Manage topics)\n' +
          '2) Trong forum gửi /id → copy chat.id (-100…)\n' +
          '3) /tgbind -100…\n' +
          '4) /tgadmins <telegram_user_id,...> (người được lệnh trong forum)',
      );
      return;
    }
    try {
      const check = await verifyTelegramForum(forumId);
      if (!check.ok) {
        await bot.sendText(
          zaloUserId,
          `Không gắn được forum:\n${check.error}\n` +
            'Bot phải là admin + forum phải bật Topics.',
        );
        return;
      }
      const existing = getTenantTelegram(tenant.id);
      const cfg = bindTenantForum({
        tenantId: tenant.id,
        forumGroupId: forumId,
        adminIds: existing?.adminIds,
      });
      await bot.sendText(
        zaloUserId,
        `Đã gắn forum${check.title ? ` «${check.title}»` : ''}\n` +
          `id=${cfg.forumGroupId}\n` +
          `bot=@${check.botUsername ?? '?'}\n` +
          (cfg.adminIds.length
            ? `TG admins: ${cfg.adminIds.join(', ')}\n`
            : 'Chưa có TG admin tenant — /tgadmins <id,...>\n') +
          'Tiếp: /addtg <group_zalo> all\n' +
          'hoặc trong forum Telegram: /useradd <group_zalo>',
      );
    } catch (err) {
      await bot.sendText(
        zaloUserId,
        `Lỗi: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  if (text === '/tgunbind') {
    const ok = unbindTenantForum(tenant.id);
    await bot.sendText(
      zaloUserId,
      ok
        ? 'Đã gỡ gắn forum (topics/map cũ vẫn trong DB — /rules kiểm tra).'
        : 'Chưa gắn forum nào.',
    );
    return;
  }

  if (text === '/tgadmins' || text.startsWith('/tgadmins ')) {
    const cfg = getTenantTelegram(tenant.id);
    if (!cfg) {
      await bot.sendText(zaloUserId, 'Chưa /tgbind forum.');
      return;
    }
    const raw = text.replace(/^\/tgadmins\s*/i, '').trim();
    if (!raw) {
      await bot.sendText(
        zaloUserId,
        `TG admins hiện tại: ${cfg.adminIds.join(', ') || '(trống)'}\n` +
          'Set: /tgadmins 111,222\n' +
          '(user id Telegram — chat bot rồi /id)',
      );
      return;
    }
    const ids = parseIdList(raw);
    const updated = setTenantTelegramAdmins(tenant.id, ids);
    await bot.sendText(
      zaloUserId,
      `Đã cập nhật TG admins: ${updated?.adminIds.join(', ') || '(trống)'}`,
    );
    return;
  }

  if (
    text === '/inbox' ||
    text.startsWith('/inbox ') ||
    text === '/ginbox' ||
    text.startsWith('/ginbox ') ||
    text === '/groupinbox' ||
    text.startsWith('/groupinbox ')
  ) {
    if (!isTelegramEnabled()) {
      await bot.sendText(
        zaloUserId,
        'Telegram chưa cấu hình trên server (TELEGRAM_BOT_TOKEN).',
      );
      return;
    }
    if (!getTenantTelegram(tenant.id)) {
      await bot.sendText(
        zaloUserId,
        'Chưa gắn forum. /tgbind <forum_group_id>\nXem /tgstatus',
      );
      return;
    }
    const parsed = parseInboxCommand(text);
    if ('error' in parsed) {
      await bot.sendText(zaloUserId, parsed.error);
      return;
    }
    try {
      const cfg = getTenantTelegram(tenant.id)!;
      if (parsed.kind === 'dm') {
        if (parsed.action === 'status') {
          const topic =
            cfg.dmInboxTopicId != null
              ? findTopicById(cfg.dmInboxTopicId)
              : null;
          await bot.sendText(
            zaloUserId,
            [
              `DM Inbox: ${cfg.dmInboxEnabled ? 'BẬT' : 'TẮT'}`,
              topic
                ? `Topic: #${topic.telegramTopicId} — ${topic.topicTitle ?? 'DM Inbox'}`
                : 'Topic: (chưa gắn)',
              '',
              inboxUsage('dm'),
            ].join('\n'),
          );
          return;
        }
        if (parsed.action === 'off') {
          setDmInbox(tenant.id, { enabled: false });
          await bot.sendText(
            zaloUserId,
            'Đã tắt DM Inbox. Tin 1-1 chưa map sẽ không vào Telegram.',
          );
          return;
        }
        const { topic, created } = await ensureDmInboxTopic(tenant.id);
        await bot.sendText(
          zaloUserId,
          [
            created ? 'Đã tạo topic DM Inbox.' : 'Dùng lại topic DM Inbox.',
            `Topic #${topic.telegramTopicId} — ${topic.topicTitle ?? 'DM Inbox'}`,
            'Đã BẬT. Tin 1-1 chưa map sẽ gom vào đây.',
          ].join('\n'),
        );
        return;
      }

      // group inbox
      if (parsed.action === 'status') {
        const topic =
          cfg.groupInboxTopicId != null
            ? findTopicById(cfg.groupInboxTopicId)
            : null;
        await bot.sendText(
          zaloUserId,
          [
            `Group Inbox: ${cfg.groupInboxEnabled ? 'BẬT' : 'TẮT'}`,
            topic
              ? `Topic: #${topic.telegramTopicId} — ${topic.topicTitle ?? 'Group Inbox'}`
              : 'Topic: (chưa gắn)',
            '',
            inboxUsage('group'),
          ].join('\n'),
        );
        return;
      }
      if (parsed.action === 'off') {
        setGroupInbox(tenant.id, { enabled: false });
        await bot.sendText(
          zaloUserId,
          'Đã tắt Group Inbox. Tin group chưa có luật sẽ không vào Telegram.',
        );
        return;
      }
      const { topic, created } = await ensureGroupInboxTopic(tenant.id);
      await bot.sendText(
        zaloUserId,
        [
          created ? 'Đã tạo topic Group Inbox.' : 'Dùng lại topic Group Inbox.',
          `Topic #${topic.telegramTopicId} — ${topic.topicTitle ?? 'Group Inbox'}`,
          'Đã BẬT. Mọi tin group chưa có luật sẽ gom vào đây.',
          'Xem ổn → /watch <id> hoặc /addrule …',
        ].join('\n'),
      );
    } catch (err) {
      await bot.sendText(
        zaloUserId,
        `Lỗi: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  if (text === '/tgstatus') {
    if (!isTelegramEnabled()) {
      await bot.sendText(
        zaloUserId,
        'Telegram chưa bật trên server (thiếu TELEGRAM_BOT_TOKEN).',
      );
      return;
    }
    const botCheck = await verifyTelegramConfig();
    const cfg = getTenantTelegram(tenant.id);
    const topics = listTopicsByTenant(tenant.id);
    let forumLine = 'Forum: (chưa /tgbind)';
    if (cfg) {
      const f = await verifyTelegramForum(cfg.forumGroupId);
      forumLine = f.ok
        ? `Forum OK: ${cfg.forumGroupId}${f.title ? ` «${f.title}»` : ''}`
        : `Forum lỗi ${cfg.forumGroupId}: ${f.error}`;
    }
    await bot.sendText(
      zaloUserId,
      [
        botCheck.ok
          ? `Bot OK (@${botCheck.botUsername ?? '?'})`
          : `Bot lỗi: ${botCheck.error}`,
        forumLine,
        cfg
          ? `TG admins: ${cfg.adminIds.join(', ') || '(trống — dùng TELEGRAM_ADMIN_IDS global nếu có)'}`
          : null,
        cfg
          ? `DM Inbox: ${cfg.dmInboxEnabled ? `BẬT #${cfg.dmInboxTopicId ?? '?'}` : 'tắt'} · Group Inbox: ${cfg.groupInboxEnabled ? `BẬT #${cfg.groupInboxTopicId ?? '?'}` : 'tắt'}`
          : null,
        `Topics: ${topics.length}`,
        ...topics.slice(0, 10).map(
          (t) =>
            `· #${t.telegramTopicId} ← ${t.sourceGroupId}` +
            (t.topicTitle ? ` (${t.topicTitle})` : ''),
        ),
        topics.length > 10 ? `… +${topics.length - 10} nữa` : null,
        'Gắn forum: /tgbind <id> · Tạo topic: /addtg … hoặc Telegram /useradd',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    return;
  }

  if (
    text === '/addtg' ||
    text.startsWith('/addtg ') ||
    text === '/watch' ||
    text.startsWith('/watch ') ||
    text === '/preview' ||
    text.startsWith('/preview ') ||
    text === '/mirror' ||
    text.startsWith('/mirror ')
  ) {
    const session = getSession(tenant.id);
    if (session?.status !== 'active') {
      await bot.sendText(zaloUserId, 'Cần /login trước.\nXem /help addtg');
      return;
    }
    if (!isTelegramEnabled()) {
      await bot.sendText(
        zaloUserId,
        'Telegram chưa cấu hình trên server (TELEGRAM_BOT_TOKEN).',
      );
      return;
    }
    if (!getTenantTelegram(tenant.id)) {
      await bot.sendText(
        zaloUserId,
        'Chưa gắn forum. /tgbind <forum_group_id>\nXem /tgstatus',
      );
      return;
    }
    const parsed = parseAddTgCommand(text);
    if ('error' in parsed) {
      await bot.sendText(zaloUserId, parsed.error);
      return;
    }
    try {
      const ids = parsed.sourceGroupIds;
      if (ids.length > 1) {
        await bot.sendText(
          zaloUserId,
          `Đang gắn ${ids.length} group → topic TG` +
            (parsed.inboundOnly ? ' (readonly)' : '') +
            '…',
        );
      }
      await ensureGroupNames(tenant.id, ids);

      const lines: string[] = [];
      let ok = 0;
      let fail = 0;
      const doHistory = parsed.filterMode === 'all';
      const api = doHistory ? getTelegramApi() : null;
      const adapter = doHistory ? sessionManager.getAdapter(tenant.id) : null;

      for (const sourceGroupId of ids) {
        try {
          const { rule, created, tgDest } = await upsertRuleWithTelegram({
            tenantId: tenant.id,
            sourceGroupId,
            zaloTargets: [],
            wantsTelegram: true,
            filterMode: parsed.filterMode,
            keywords: parsed.keywords,
            inboundOnly: parsed.inboundOnly,
            threadKind: 'group',
            mergeExistingZalo: true,
          });
          ok += 1;
          const sourceLabel = formatGroupLabel(tenant.id, rule.sourceGroupId);
          lines.push(
            `${created ? '+' : '~'} #${rule.id} ${sourceLabel} → ${tgDest ?? '?'}` +
              (parsed.filterMode === 'keywords'
                ? ` [${parsed.keywords.join(',')}]`
                : ' [all]'),
          );

          if (doHistory && tgDest && adapter && api && sessionManager.isRunning(tenant.id)) {
            const topicId = parseTelegramDest(tgDest);
            const topic = topicId != null ? findTopicById(topicId) : null;
            if (topic) {
              try {
                const hist = await backfillTopicHistory(
                  api,
                  adapter,
                  topic,
                  HISTORY_DEFAULT_LIMIT,
                );
                lines.push(
                  `  ↳ history +${hist.loaded}` +
                    (hist.skipped ? ` (có sẵn ${hist.skipped})` : '') +
                    (hist.failed ? ` lỗi ${hist.failed}` : ''),
                );
              } catch (histErr) {
                lines.push(
                  `  ↳ history lỗi: ${histErr instanceof Error ? histErr.message : histErr}`,
                );
              }
            }
          }
        } catch (err) {
          fail += 1;
          logger.error({ err, sourceGroupId }, 'addtg/watch failed');
          lines.push(
            `✗ ${sourceGroupId} — ${err instanceof Error ? err.message : 'lỗi'}`,
          );
        }
      }

      await bot.sendText(
        zaloUserId,
        [
          `✅ xong: ok=${ok} fail=${fail}`,
          ...lines,
          parsed.inboundOnly ? '(readonly — không reply topic→Zalo)' : '',
          'Xem forum Telegram; ổn thì /addrule keywords sang group đích.',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    } catch (err) {
      await bot.sendText(
        zaloUserId,
        `Lỗi: ${err instanceof Error ? err.message : String(err)}\n\n${ADDTG_USAGE}`,
      );
    }
    return;
  }

  if (text === '/addrule' || text.startsWith('/addrule ')) {
    const session = getSession(tenant.id);
    if (session?.status !== 'active') {
      await bot.sendText(zaloUserId, 'Cần /login trước.\nXem /help addrule');
      return;
    }
    const parsed = parseAddRuleCommand(text);
    if ('error' in parsed) {
      await bot.sendText(zaloUserId, parsed.error);
      return;
    }
    if (parsed.wantsTelegram && !isTelegramEnabled()) {
      await bot.sendText(
        zaloUserId,
        'Token tg cần TELEGRAM_BOT_TOKEN trên server.',
      );
      return;
    }
    if (parsed.wantsTelegram && !getTenantTelegram(tenant.id)) {
      await bot.sendText(zaloUserId, 'Chưa gắn forum. /tgbind <forum_id>');
      return;
    }
    try {
      await ensureGroupNames(tenant.id, [parsed.sourceGroupId, ...parsed.targets]);
      const { rule, created, removedIds } = await upsertRuleWithTelegram({
        tenantId: tenant.id,
        sourceGroupId: parsed.sourceGroupId,
        zaloTargets: parsed.targets,
        wantsTelegram: parsed.wantsTelegram,
        filterMode: parsed.filterMode,
        keywords: parsed.keywords,
        mergeExistingZalo: false,
      });
      const cycles = detectSimpleCycles(
        listRules(tenant.id).map((r) => ({
          sourceGroupId: r.sourceGroupId,
          targets: r.targets,
        })),
      );
      const sourceLabel = formatGroupLabel(tenant.id, rule.sourceGroupId);
      const targetLabels = formatGroupList(tenant.id, rule.targets);
      let msg =
        `${created ? 'Đã tạo' : 'Đã cập nhật'} luật #${rule.id}\n` +
        `${sourceLabel}\n→ ${targetLabels}\n` +
        `Lọc: ${rule.filterMode}` +
        (rule.filterMode === 'keywords' ? ` [${rule.keywords.join(', ')}]` : '');
      if (removedIds.length > 0) {
        msg += `\nĐã gỡ luật cũ: ${removedIds.map((id) => `#${id}`).join(', ')}`;
      }
      if (cycles.length) msg += `\n⚠️ Cảnh báo vòng lặp: ${cycles.join('; ')}`;
      await bot.sendText(zaloUserId, msg);
    } catch (err) {
      await bot.sendText(
        zaloUserId,
        `Lỗi: ${err instanceof Error ? err.message : String(err)}\n\n${ADDRULE_USAGE}`,
      );
    }
    return;
  }

  if (text === '/rules' || text.startsWith('/rules ')) {
    const parts = text.split(/\s+/);
    const sub = parts[1]?.toLowerCase();
    const rules = listRules(tenant.id);

    if (!sub) {
      if (rules.length === 0) {
        await bot.sendText(zaloUserId, 'Chưa có luật. /addrule');
        return;
      }
      await ensureGroupNames(
        tenant.id,
        rules.flatMap((r) => [r.sourceGroupId, ...r.targets]),
      );
      const lines = rules.map((r) => {
        const flag = r.enabled ? 'ON' : 'OFF';
        const source = formatGroupLabel(tenant.id, r.sourceGroupId);
        const targets = formatGroupList(tenant.id, r.targets);
        return (
          `#${r.id} [${flag}] ${source}\n→ ${targets}\n` +
          `Lọc: ${r.filterMode}` +
          (r.filterMode === 'keywords' ? ` (${r.keywords.join('|')})` : '')
        );
      });
      await bot.sendText(
        zaloUserId,
        `${lines.join('\n\n')}\n\n` +
          `/rules set <id> <đích,...> all\n` +
          `/rules off <id> | /rules on <id> | /rules del <id>`,
      );
      return;
    }

    if (sub === 'set') {
      const parsed = parseSetRuleArgs(parts.slice(2).join(' '));
      if ('error' in parsed) {
        await bot.sendText(zaloUserId, parsed.error);
        return;
      }
      const existing = getRule(parsed.ruleId);
      if (!existing || existing.tenantId !== tenant.id) {
        await bot.sendText(zaloUserId, 'Không tìm thấy luật.');
        return;
      }
      if (parsed.wantsTelegram && !isTelegramEnabled()) {
        await bot.sendText(
          zaloUserId,
          'Token tg cần TELEGRAM_BOT_TOKEN trên server.',
        );
        return;
      }
      if (parsed.wantsTelegram && !getTenantTelegram(tenant.id)) {
        await bot.sendText(zaloUserId, 'Chưa gắn forum. /tgbind <forum_id>');
        return;
      }
      try {
        await ensureGroupNames(tenant.id, [
          existing.sourceGroupId,
          ...parsed.targets,
        ]);
        const updated = await updateRuleWithTelegram({
          ruleId: parsed.ruleId,
          tenantId: tenant.id,
          sourceGroupId: existing.sourceGroupId,
          zaloTargets: parsed.targets,
          wantsTelegram: parsed.wantsTelegram,
          filterMode: parsed.filterMode,
          keywords: parsed.keywords,
        });
        if (!updated) {
          await bot.sendText(zaloUserId, 'Không tìm thấy luật.');
          return;
        }
        const cycles = detectSimpleCycles(
          listRules(tenant.id).map((r) => ({
            sourceGroupId: r.sourceGroupId,
            targets: r.targets,
          })),
        );
        let msg =
          `Đã sửa luật #${updated.id}\n` +
          `${formatGroupLabel(tenant.id, updated.sourceGroupId)}\n` +
          `→ ${formatGroupList(tenant.id, updated.targets)}\n` +
          `Lọc: ${updated.filterMode}` +
          (updated.filterMode === 'keywords'
            ? ` [${updated.keywords.join(', ')}]`
            : '');
        if (cycles.length) msg += `\n⚠️ Cảnh báo vòng lặp: ${cycles.join('; ')}`;
        await bot.sendText(zaloUserId, msg);
      } catch (err) {
        await bot.sendText(
          zaloUserId,
          `Lỗi: ${err instanceof Error ? err.message : String(err)}\n\n${RULES_SET_USAGE}`,
        );
      }
      return;
    }

    const id = Number(parts[2]);
    if (!Number.isFinite(id)) {
      await bot.sendText(
        zaloUserId,
        'Dùng: /rules set <id> <đích,...> all | /rules on|off|del <id>',
      );
      return;
    }
    const rule = getRule(id);
    if (!rule || rule.tenantId !== tenant.id) {
      await bot.sendText(zaloUserId, 'Không tìm thấy luật.');
      return;
    }
    const rulePath =
      `${formatGroupLabel(tenant.id, rule.sourceGroupId)}\n→ ${formatGroupList(tenant.id, rule.targets)}`;
    if (sub === 'on') {
      setRuleEnabled(id, true);
      await bot.sendText(zaloUserId, `Đã bật luật #${id}\n${rulePath}`);
      return;
    }
    if (sub === 'off') {
      setRuleEnabled(id, false);
      await bot.sendText(zaloUserId, `Đã tắt luật #${id}\n${rulePath}`);
      return;
    }
    if (sub === 'del' || sub === 'delete' || sub === 'rm') {
      deleteRule(id);
      await bot.sendText(zaloUserId, `Đã xóa luật #${id}\n${rulePath}`);
      return;
    }
    await bot.sendText(
      zaloUserId,
      'Dùng: /rules set <id> <đích,...> all | /rules on|off|del <id>',
    );
    return;
  }

  if (text === '/keywords' || text.startsWith('/keywords ')) {
    const rest = text.replace(/^\/keywords\s*/i, '').trim();
    const m = rest.match(/^(\d+)\s+(.+)$/);
    if (!m) {
      await bot.sendText(
        zaloUserId,
        'Format: /keywords <id_luật> <từ_khóa,...>\nVí dụ: /keywords 3 sale,hot\nXem id: /rules',
      );
      return;
    }
    const ruleId = Number(m[1]);
    const kws = m[2]!
      .split(/[,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rule = getRule(ruleId);
    if (!rule || rule.tenantId !== tenant.id) {
      await bot.sendText(zaloUserId, 'Không tìm thấy luật.');
      return;
    }
    const updated = addKeywords(ruleId, kws);
    await bot.sendText(
      zaloUserId,
      `Đã cập nhật keywords luật #${ruleId}: ${updated?.keywords.join(', ') ?? ''}`,
    );
    return;
  }

  if (text === '/pause') {
    setRelayEnabled(tenant.id, false);
    await sessionManager.stopTenant(tenant.id);
    await bot.sendText(zaloUserId, 'Đã tạm dừng chuyển tiếp.');
    return;
  }

  if (text === '/resume') {
    setRelayEnabled(tenant.id, true);
    const session = getSession(tenant.id);
    if (session?.status === 'active' && session.sessionPath) {
      const fresh = findTenantByBotUserId(zaloUserId)!;
      await sessionManager.startTenant(
        { ...fresh, relayEnabled: true },
        session.sessionPath,
      );
      await bot.sendText(zaloUserId, 'Đã bật lại chuyển tiếp.');
    } else {
      await bot.sendText(zaloUserId, 'Relay bật nhưng chưa có session — /login trước.');
    }
    return;
  }

  if (text.startsWith('/')) {
    await bot.sendText(zaloUserId, 'Lệnh không rõ. /help');
  }
}
