const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ALPHANUMERIC = `0123456789${LETTERS}`;

export const UID_PATTERN = /^[A-Za-z][A-Za-z0-9]{10}$/;

function pick(alphabet: string): string {
  const limit = 256 - (256 % alphabet.length);
  const byte = new Uint8Array(1);
  for (;;) {
    crypto.getRandomValues(byte);
    if (byte[0]! < limit) return alphabet[byte[0]! % alphabet.length]!;
  }
}

/** A DHIS2-style UID: a letter, then ten letters or digits. */
export function generateUid(): string {
  let uid = pick(LETTERS);
  for (let i = 0; i < 10; i++) uid += pick(ALPHANUMERIC);
  return uid;
}
