// Validate before uppercasing. Unicode case conversion can turn an unrelated
// identifier into ASCII, so only the permitted Latin letters should change.
const productCode = /^[A-Za-z0-9〇\p{Unified_Ideograph}][A-Za-z0-9〇\p{Unified_Ideograph}._/-]*$/u;

export function isProductCode(value: string): boolean {
  // Reject invisible controls even at the edges, before trim can erase them.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return false;
  const code = value.trim();
  return code.length <= 100 && productCode.test(code);
}
