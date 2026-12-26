// Mirrors the password rules in the API, which enforces them.
const MINIMUM_PASSWORD = 8;
const COMMON_PASSWORDS = new Set([
  '12345678', '123456789', 'password', 'password1',
  'qwerty123', 'abc12345', 'iloveyou', 'admin123',
]);

export function passwordProblem(password: string): string | null {
  if (password.length < MINIMUM_PASSWORD) return 'Use a password of at least 8 characters.';
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return 'Choose a less common password.';
  return null;
}

// Without look-alike characters (0/O, 1/l/I), so a copied-down password is readable.
const SETS = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%*?-_'];

/** An unbiased random whole number below `limit`, from the browser's secure generator. */
function randomBelow(limit: number) {
  const ceiling = 2 ** 32 - (2 ** 32 % limit);
  const value = new Uint32Array(1);
  do crypto.getRandomValues(value); while (value[0] >= ceiling);
  return value[0] % limit;
}

const pick = (characters: string) => characters[randomBelow(characters.length)];

export function generatePassword(length = 16) {
  const all = SETS.join('');
  // One of each kind, the rest from all of them, then shuffled.
  const characters = [...SETS.map(pick), ...Array.from({ length: length - SETS.length }, () => pick(all))];
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const other = randomBelow(index + 1);
    [characters[index], characters[other]] = [characters[other], characters[index]];
  }
  return characters.join('');
}
