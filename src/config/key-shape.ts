/**
 * Values shaped like a provider API key. The config never holds a credential, so such a value is
 * rejected wherever a config or role value is read, and is never echoed back in a message.
 * Leaf module: no imports.
 */

export const KEY_SHAPED = /^(sk-|xai-|AIza|pplx-)/i;

export function isKeyShaped(value: string): boolean {
  return KEY_SHAPED.test(value.trim());
}

/** `"value"` for messages, or a placeholder when the value looks like a key. */
export function quoteValue(value: string): string {
  return isKeyShaped(value) ? "(a value that looks like an API key, not shown)" : `"${value}"`;
}
