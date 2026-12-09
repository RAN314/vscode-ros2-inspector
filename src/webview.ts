import * as crypto from 'crypto';

/** 生成 Webview CSP 使用的一次性 nonce。 */
export function makeNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}

/** 转义插入 HTML 的文本。 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}
