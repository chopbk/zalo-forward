export type ParsedAddTg = {
  /** Một hoặc nhiều group nguồn (id cách nhau dấu phẩy) */
  sourceGroupIds: string[];
  filterMode: 'all' | 'keywords';
  keywords: string[];
  /** true = chỉ Zalo→TG, không reply topic→Zalo */
  inboundOnly: boolean;
};

export const ADDTG_USAGE =
  `Format:\n` +
  `/addtg <id_nguồn[,id2,...]> [all|keywords <từ_khóa,...>] [twoway]\n` +
  `/watch <id_nguồn[,id2,...]>  — alias xem trước: forward ALL → topic TG\n\n` +
  `Mỗi group Zalo → 1 topic riêng trong forum (readonly mặc định).\n` +
  `Dùng để xem group nào ổn rồi mới /addrule keywords sang group Zalo đích.\n\n` +
  `Ví dụ:\n` +
  `/watch 9045111\n` +
  `/watch 9045111,9045222,9045333\n` +
  `/addtg 9045111 all\n` +
  `/addtg 9045111 keywords sale,hot\n` +
  `/addtg 9045111 all twoway`;

/**
 * Parse: /addtg|/watch|/preview <id[,id2,...]> [all|keywords <kw,...>] [readonly|twoway]
 * Mặc định inboundOnly=true (readonly), filterMode=all.
 */
export function parseAddTgCommand(text: string): ParsedAddTg | { error: string } {
  let raw = text
    .trim()
    .replace(/^\/(addtg|watch|preview|mirror)\s*/i, '')
    .trim();
  if (!raw) return { error: ADDTG_USAGE };

  let inboundOnly = true;
  if (/\b(twoway|readwrite|rw|2way)\b/i.test(raw)) {
    inboundOnly = false;
    raw = raw.replace(/\b(twoway|readwrite|rw|2way)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  }
  if (/\b(readonly|oneway|inbound_only|1way|ro)\b/i.test(raw)) {
    inboundOnly = true;
    raw = raw
      .replace(/\b(readonly|oneway|inbound_only|1way|ro)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const m = raw.match(/^(\S+)(?:\s+(all|keywords)(?:\s+(.+))?)?\s*$/i);
  if (!m) return { error: `Sai format.\n\n${ADDTG_USAGE}` };

  const sourceGroupIds = [
    ...new Set(
      m[1]!
        .split(/[,;]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (sourceGroupIds.length === 0) {
    return { error: ADDTG_USAGE };
  }

  const mode = (m[2] ?? 'all').toLowerCase();
  if (mode === 'all') {
    return { sourceGroupIds, filterMode: 'all', keywords: [], inboundOnly };
  }
  if (mode === 'keywords') {
    const keywords = (m[3] ?? '')
      .split(/[,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (keywords.length === 0) {
      return {
        error:
          `Chế độ keywords cần ít nhất 1 từ khóa.\n` +
          `Ví dụ: /addtg ${sourceGroupIds[0]} keywords sale,hot\n\n` +
          ADDTG_USAGE,
      };
    }
    return { sourceGroupIds, filterMode: 'keywords', keywords, inboundOnly };
  }
  return { error: `Sai format.\n\n${ADDTG_USAGE}` };
}
