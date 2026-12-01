/**
 * Đổi format tin tín hiệu hàng hóa (cũ → mới) khi khớp mẫu.
 * Hỗ trợ HCT (tên + (CODE)) và TradingView (mã trần SILVERH2027).
 * Không khớp → trả về null (giữ nguyên tin gốc).
 */

const MONTH_RE = /tháng\s+(\d{1,2})/i;

/** Ticker TV / code HCT: SILVERH2027, ZLEF27, SIH27… */
const TICKER_RE = '[A-Z][A-Z0-9]{2,31}';

/** 1226.54 → 1,226.54 ; giữ số thập phân gốc; bỏ .00 thừa ở PnL riêng. */
export function formatPrice(raw: string): string {
  const cleaned = raw.replace(/,/g, '').trim();
  const neg = cleaned.startsWith('-') || cleaned.startsWith('−');
  const body = cleaned.replace(/^[-−]/, '');
  if (!/^\d+(\.\d+)?$/.test(body)) return raw.trim();
  const [intPart, dec] = body.split('.');
  const withSep = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const out = dec != null ? `${withSep}.${dec}` : withSep;
  return neg ? `−${out}` : out;
}

/** +124.50 giữ; +499.00 → +499 ; -312.00 → −312 */
export function formatPnl(raw: string): string {
  const m = raw.trim().match(/^([+\-−]?)([\d,]+(?:\.\d+)?)/);
  if (!m) return raw.trim();
  const signChar = m[1] === '-' || m[1] === '−' ? '−' : m[1] === '+' ? '+' : '';
  let num = m[2].replace(/,/g, '');
  if (/\.0+$/.test(num)) num = num.replace(/\.0+$/, '');
  else if (/\.(\d*?)0+$/.test(num) && !/\.\d*[1-9]0$/.test(num)) {
    // keep meaningful decimals like .50; strip only all-zero decimals already handled
  }
  // Strip trailing .00 only (already), keep .50
  const formatted = formatPrice(num);
  return `${signChar}${formatted}`;
}

function upperVi(s: string): string {
  return s.trim().toLocaleUpperCase('vi-VN');
}

/** "Đậu tương tháng 1" → pending: "ĐẬU TƯƠNG THÁNG 1" | short: "ĐẬU TƯƠNG T1" */
export function formatProductName(name: string, style: 'pending' | 'short'): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (style === 'pending') {
    return upperVi(n);
  }
  return upperVi(n.replace(MONTH_RE, (_m, d: string) => `T${d}`));
}

/** Hiển thị: "ĐẬU TƯƠNG T1 (ZSEF27)" hoặc "SILVERH2027" nếu product ≡ code. */
export function formatInstrument(product: string, code: string): string {
  const p = product.trim();
  const c = code.trim().toUpperCase();
  if (!p || p.toUpperCase() === c) return c;
  return `${p} (${c})`;
}

function sideLabel(side: string): { muaBan: 'MUA' | 'BÁN'; limit: 'Buy Limit' | 'Sell Limit' } {
  const s = side.toLowerCase();
  if (s.startsWith('bán') || s.startsWith('ban') || s === 'sell') {
    return { muaBan: 'BÁN', limit: 'Sell Limit' };
  }
  return { muaBan: 'MUA', limit: 'Buy Limit' };
}

/**
 * Parse "Khô đậu tương tháng 1 (ZMEF27)" hoặc ticker trần "SILVERH2027".
 * Trả về product (display) + code.
 */
export function parseInstrumentTail(raw: string): { product: string; code: string } | null {
  const s = raw.trim();
  const withCode = s.match(new RegExp(`^(.+?)\\s+\\((${TICKER_RE})\\)$`, 'i'));
  if (withCode) {
    return { product: withCode[1]!.trim(), code: withCode[2]!.toUpperCase() };
  }
  const bare = s.match(new RegExp(`^(${TICKER_RE})$`, 'i'));
  if (bare) {
    const code = bare[1]!.toUpperCase();
    return { product: code, code };
  }
  return null;
}

export function reformatSignalMessage(text: string): string | null {
  const t = text.replace(/\r\n/g, '\n').trim();
  if (!t) return null;

  return (
    tryPendingNew(t) ??
    tryPendingUpdate(t) ??
    tryFilled(t) ??
    tryTakeProfit(t) ??
    tryStopLoss(t)
  );
}

/** 🔹/🔸 [Chờ] Mua|Bán ... tại giá ... (không có chữ Cập nhật) */
function tryPendingNew(t: string): string | null {
  // Không dùng [🔹🔸] — surrogate pair trong character class sẽ match sai
  const m = t.match(
    new RegExp(
      `^(?:🔹|🔸)\\s*\\[Chờ\\]\\s*(Mua|Bán)\\s+(.+?)\\s+tại giá\\s+([\\d.,]+)\\s*\\n+Dừng lỗ:\\s*([\\d.,]+)\\s*[·•.]\\s*Chốt lời:\\s*([\\d.,]+)\\s*\\n+([\\s\\S]+)$`,
      'i',
    ),
  );
  if (!m) return null;
  const inst = parseInstrumentTail(m[2]!);
  if (!inst) return null;
  const side = sideLabel(m[1]!);
  const product = formatProductName(inst.product, 'pending');
  const code = inst.code;
  const entry = formatPrice(m[3]!);
  const sl = formatPrice(m[4]!);
  const tp = formatPrice(m[5]!);
  const limitWord = side.limit;
  const waitLabel = side.muaBan === 'MUA' ? 'chờ mua' : 'chờ bán';
  const emoji = side.muaBan === 'MUA' ? '🟢' : '🔸';

  return [
    `🔔 [CHỜ ${side.muaBan}] ${formatInstrument(product, code)}`,
    '',
    `${emoji} Giá ${waitLabel} (${limitWord}): ${entry}`,
    `🛑 Dừng lỗ: ${sl}`,
    `🎯 Chốt lời: ${tp}`,
    '',
    `📌 A/C tiến hành đặt lệnh ${limitWord} theo mức giá trên, đồng thời thiết lập Dừng lỗ và Chốt lời tương ứng nhé ạ`,
  ].join('\n');
}

function formatPendingUpdate(opts: {
  side: ReturnType<typeof sideLabel>;
  product: string;
  code: string;
  price: string;
  priceOld: string | null;
  sl: string;
  slOld: string | null;
  tp: string;
  tpOld: string | null;
}): string {
  const { side, product, code, price, priceOld, sl, slOld, tp, tpOld } = opts;
  const priceLine = priceOld
    ? `🔸 Giá ${side.limit}: ${price} (Cũ: ${priceOld})`
    : `🔸 Giá ${side.limit}: ${price}`;
  const slLine = slOld ? `🛑 Dừng lỗ: ${sl} (Cũ: ${slOld})` : `🛑 Dừng lỗ: ${sl}`;
  const tpLine = tpOld ? `🎯 Chốt lời: ${tp} (Cũ: ${tpOld})` : `🎯 Chốt lời: ${tp}`;

  return [
    `🔄 [CẬP NHẬT LỆNH CHỜ ${side.muaBan}] ${formatInstrument(product, code)}`,
    '',
    priceLine,
    slLine,
    tpLine,
    '',
    `📌 A/C vui lòng điều chỉnh lệnh ${side.limit}, Dừng lỗ và Chốt lời theo các mức giá mới bên trên nhé ạ`,
  ].join('\n');
}

/** 🔹/🔸 [Chờ] Cập nhật lệnh chờ mua|bán ... */
function tryPendingUpdate(t: string): string | null {
  return tryPendingUpdateDetailed(t) ?? tryPendingUpdateCompact(t);
}

/** Chi tiết nhiều dòng: Giá chờ / Dừng lỗ / Chốt lời (± cũ) */
function tryPendingUpdateDetailed(t: string): string | null {
  const m = t.match(
    new RegExp(
      `^(?:🔹|🔸)\\s*\\[Chờ\\]\\s*Cập nhật lệnh chờ\\s+(mua|bán)\\s+(.+?)[:.]?\\s*\\n+Giá chờ:\\s*([\\d.,]+)(?:\\s*\\(cũ\\s*([\\d.,]+)\\))?\\s*\\n+Dừng lỗ:\\s*([\\d.,]+)(?:\\s*\\(cũ\\s*([\\d.,]+)\\))?\\s*\\n+Chốt lời:\\s*([\\d.,]+)(?:\\s*\\(cũ\\s*([\\d.,]+)\\))?\\s*\\n+([\\s\\S]+)$`,
      'i',
    ),
  );
  if (!m) return null;
  const inst = parseInstrumentTail(m[2]!);
  if (!inst) return null;
  return formatPendingUpdate({
    side: sideLabel(m[1]!),
    product: formatProductName(inst.product, 'short'),
    code: inst.code,
    price: formatPrice(m[3]!),
    priceOld: m[4] ? formatPrice(m[4]) : null,
    sl: formatPrice(m[5]!),
    slOld: m[6] ? formatPrice(m[6]) : null,
    tp: formatPrice(m[7]!),
    tpOld: m[8] ? formatPrice(m[8]) : null,
  });
}

/**
 * Rút gọn 1 dòng:
 * Giá chờ mới: 41.670 - SL: 43.012 - TP: 37.913
 */
function tryPendingUpdateCompact(t: string): string | null {
  const m = t.match(
    new RegExp(
      `^(?:🔹|🔸)\\s*\\[Chờ\\]\\s*Cập nhật lệnh chờ\\s+(mua|bán)\\s+(.+?)[:.]?\\s*\\n+Giá chờ\\s*mới:\\s*([\\d.,]+)\\s*[-–—]\\s*SL:\\s*([\\d.,]+)\\s*[-–—]\\s*TP:\\s*([\\d.,]+)\\s*\\n+([\\s\\S]+)$`,
      'i',
    ),
  );
  if (!m) return null;
  const inst = parseInstrumentTail(m[2]!);
  if (!inst) return null;
  return formatPendingUpdate({
    side: sideLabel(m[1]!),
    product: formatProductName(inst.product, 'short'),
    code: inst.code,
    price: formatPrice(m[3]!),
    priceOld: null,
    sl: formatPrice(m[4]!),
    slOld: null,
    tp: formatPrice(m[5]!),
    tpOld: null,
  });
}

/** 🔵 Mua ... [n] tại giá ... — HCT có PnL; TradingView có thể không */
function tryFilled(t: string): string | null {
  const m = t.match(
    new RegExp(
      `^🔵\\s*(Mua|Bán)\\s+(.+?)\\s*\\[(\\d+)\\]\\s+tại giá\\s+([\\d.,]+)\\s*\\n+❌\\s*Dừng lỗ:\\s*([\\d.,]+)(?:\\s*\\(([+\\-−][\\d.,]+)\\s*USD\\/Lot\\))?\\s*\\n+((?:✅\\s*TP\\d+:\\s*[\\d.,]+(?:\\s*\\([+\\-−][\\d.,]+\\s*USD\\/Lot\\))?\\s*\\n?)+)\\s*Lúc\\s+(\\d{1,2}:\\d{2}:\\d{2})\\s*$`,
      'i',
    ),
  );
  if (!m) return null;
  const inst = parseInstrumentTail(m[2]!);
  if (!inst) return null;
  const side = sideLabel(m[1]!);
  const product = formatProductName(inst.product, 'short');
  const code = inst.code;
  const ticket = m[3]!;
  const entry = formatPrice(m[4]!);
  const sl = formatPrice(m[5]!);
  const slPnl = m[6] ? formatPnl(m[6]) : null;
  const tpBlock = m[7]!;
  const time = m[8]!;

  const tpLines: string[] = [];
  const tpRe =
    /✅\s*TP(\d+):\s*([\d.,]+)(?:\s*\(([+\-−][\d.,]+)\s*USD\/Lot\))?/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tpRe.exec(tpBlock))) {
    if (tm[3]) {
      tpLines.push(
        `🎯 TP${tm[1]}: ${formatPrice(tm[2]!)} (${formatPnl(tm[3])} USD/Lot)`,
      );
    } else {
      tpLines.push(`🎯 TP${tm[1]}: ${formatPrice(tm[2]!)}`);
    }
  }
  if (tpLines.length === 0) return null;

  const slLine = slPnl
    ? `❌ Dừng lỗ: ${sl} (${slPnl} USD/Lot)`
    : `❌ Dừng lỗ: ${sl}`;

  return [
    `🔵 [LỆNH ${side.muaBan} ĐÃ KHỚP] ${formatInstrument(product, code)} [${ticket}]`,
    '',
    `💰 Giá vào lệnh: ${entry}`,
    slLine,
    '',
    ...tpLines,
    '',
    `🕒 Thời gian: ${time}`,
  ].join('\n');
}

/** ✅ / ✅✅ / ✅✅✅ ... đạt TPn */
function tryTakeProfit(t: string): string | null {
  const m = t.match(
    new RegExp(
      `^(✅{1,3})\\s+(.+?)\\s*\\[(\\d+)\\]\\s+đạt\\s+(TP[123])\\s+tại\\s+([\\d.,]+)\\s*\\(giá vào\\s+([\\d.,]+)\\)\\.?\\s*\\n+Lãi:\\s*([+\\-−][\\d.,]+)\\s*USD\\/Lot\\s*\\n+([\\s\\S]*?)Lúc\\s+(\\d{1,2}:\\d{2}:\\d{2})\\s*$`,
      'i',
    ),
  );
  if (!m) return null;
  const inst = parseInstrumentTail(m[2]!);
  if (!inst) return null;
  const level = m[4]!.toUpperCase() as 'TP1' | 'TP2' | 'TP3';
  const product = formatProductName(inst.product, 'short');
  const code = inst.code;
  const ticket = m[3]!;
  const hit = formatPrice(m[5]!);
  const entry = formatPrice(m[6]!);
  const pnl = formatPnl(m[7]!);
  const time = m[9]!;
  const label = formatInstrument(product, code);

  if (level === 'TP1') {
    return [
      `🎯 [CHỐT LỜI TP1] ${label} [${ticket}]`,
      '',
      `✅ Giá khớp TP1: ${hit}`,
      `💰 Giá vào lệnh: ${entry}`,
      `🟢 Lợi nhuận: ${pnl} USD/Lot`,
      '',
      `🕒 Thời gian: ${time}`,
      '',
      `🎉 Chúc mừng A/C đã chốt lời thành công`,
    ].join('\n');
  }
  if (level === 'TP2') {
    return [
      `🎯🎯 [CHỐT LỜI TP2] ${label} [${ticket}]`,
      '',
      `✅ Giá khớp TP2: ${hit}`,
      `💰 Giá vào lệnh: ${entry}`,
      `🟢 Lợi nhuận: ${pnl} USD/Lot`,
      '',
      `🕒 Thời gian: ${time}`,
      '',
      `🎉 Chúc mừng A/C tiếp tục chốt lời thành công`,
    ].join('\n');
  }
  return [
    `🏆🏆🏆 [HOÀN THÀNH TP3] ${label} [${ticket}]`,
    '',
    `✅ Giá khớp TP3: ${hit}`,
    `💰 Giá vào lệnh: ${entry}`,
    `🟢 Lợi nhuận: ${pnl} USD/Lot`,
    '',
    `🎯 Toàn bộ vị thế đã được tất toán`,
    '',
    `🎉 Chúc mừng Anh/Chị đã chốt lời thành công`,
    '',
    `🕒 Thời gian: ${time}`,
  ].join('\n');
}

/**
 * STP chi tiết / ngắn — HCT có (CODE); TradingView mã trần.
 */
function tryStopLoss(t: string): string | null {
  const detailed = t.match(
    new RegExp(
      `^(?:❌|⛔)\\s+(.+?)\\s*\\[(\\d+)\\]\\s+chạm dừng lỗ\\s+tại\\s+([\\d.,]+)\\s*\\(giá vào\\s+([\\d.,]+)\\)\\.?\\s*\\n+Lỗ:\\s*([+\\-−][\\d.,]+)\\s*USD\\/Lot\\s*\\n+Lúc\\s+(\\d{1,2}:\\d{2}:\\d{2})\\s*$`,
      'i',
    ),
  );
  if (detailed) {
    const inst = parseInstrumentTail(detailed[1]!);
    if (!inst) return null;
    const product = formatProductName(inst.product, 'short');
    const code = inst.code;
    const ticket = detailed[2]!;
    const sl = formatPrice(detailed[3]!);
    const entry = formatPrice(detailed[4]!);
    const loss = formatPnl(detailed[5]!);
    const time = detailed[6]!;
    return [
      `⛔ [CHẠM DỪNG LỖ] ${formatInstrument(product, code)} [${ticket}]`,
      '',
      `🛑 Giá dừng lỗ: ${sl}`,
      `💰 Giá vào lệnh: ${entry}`,
      `🔴 Lỗ: ${loss} USD/Lot`,
      '',
      `🕒 Thời gian: ${time}`,
      '',
      `💙 HCT tiếp tục theo dõi thị trường và chờ đợi cơ hội giao dịch tốt hơn. Mong A/C giữ vững kỷ luật giao dịch`,
    ].join('\n');
  }

  const simple = t.match(
    new RegExp(
      `^(?:⛔|❌)\\s+(.+?)\\s*\\[(\\d+)\\]\\s+chạm dừng lỗ\\.?\\s*(.*)$`,
      'is',
    ),
  );
  if (!simple) return null;
  const inst = parseInstrumentTail(simple[1]!);
  if (!inst) return null;
  const product = formatProductName(inst.product, 'short');
  const code = inst.code;
  const ticket = simple[2]!;

  return [
    `⛔ [CHẠM DỪNG LỖ] ${formatInstrument(product, code)} [${ticket}]`,
    '',
    `🛑 Lệnh đã chạm mức Stop Loss.`,
    `📌 Vị thế được đóng theo mức dừng lỗ.`,
    '',
    `💙 HCT tiếp tục theo dõi thị trường và chờ đợi cơ hội giao dịch tốt hơn. Mong A/C giữ vững kỷ luật giao dịch`,
  ].join('\n');
}
