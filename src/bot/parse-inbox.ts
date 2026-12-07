export type InboxKind = 'dm' | 'group';

export type ParsedInboxCommand =
  | { kind: InboxKind; action: 'status' | 'on' | 'off' }
  | { error: string };

const DM_USAGE =
  `/inbox on — tạo topic gom tin 1-1 + bật\n` +
  `/inbox off — tắt\n` +
  `/inbox — xem trạng thái\n\n` +
  `Tin 1-1 chưa /useradd|/watch → vào DM Inbox.\n` +
  `Thấy hay → /watch <id> hoặc Telegram /useradd <id> user`;

const GROUP_USAGE =
  `/ginbox on — tạo topic gom tin group + bật\n` +
  `/ginbox off — tắt\n` +
  `/ginbox — xem trạng thái\n\n` +
  `Tin group chưa có luật → vào Group Inbox (1 topic).\n` +
  `Xem group nào ổn → /watch <id> hoặc /addrule …`;

export function inboxUsage(kind: InboxKind): string {
  return kind === 'dm' ? DM_USAGE : GROUP_USAGE;
}

/**
 * Parse /inbox|/ginbox|/groupinbox [on|off|status]
 */
export function parseInboxCommand(
  text: string,
): ParsedInboxCommand {
  const raw = text.trim();
  const m = raw.match(/^\/(inbox|dminbox|ginbox|groupinbox|g-inbox)\s*(.*)$/i);
  if (!m) return { error: DM_USAGE };

  const cmd = m[1]!.toLowerCase();
  const kind: InboxKind =
    cmd === 'ginbox' || cmd === 'groupinbox' || cmd === 'g-inbox'
      ? 'group'
      : 'dm';
  const arg = (m[2] ?? '').trim().toLowerCase();

  if (!arg || arg === 'status' || arg === 'st') {
    return { kind, action: 'status' };
  }
  if (arg === 'on' || arg === 'enable' || arg === '1') {
    return { kind, action: 'on' };
  }
  if (arg === 'off' || arg === 'disable' || arg === '0') {
    return { kind, action: 'off' };
  }
  return { error: inboxUsage(kind) };
}
