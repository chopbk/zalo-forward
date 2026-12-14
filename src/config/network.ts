import dns from 'node:dns';
import net from 'node:net';

/**
 * VPS thường có IPv6 DNS nhưng route IPv6 tới Telegram hỏng.
 * Node Happy Eyeballs (autoSelectFamily) vẫn thử IPv6 trước → fetch ETIMEDOUT
 * dù curl -4 / IPv4 trực tiếp OK. Ép IPv4 sớm trước mọi outbound.
 */
export function preferIpv4Outbound(): void {
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch {
    // Node cũ hơn
  }
  try {
    if (typeof net.setDefaultAutoSelectFamily === 'function') {
      net.setDefaultAutoSelectFamily(false);
    }
  } catch {
    // Node không hỗ trợ
  }
}
