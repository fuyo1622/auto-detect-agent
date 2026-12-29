/**
 * Public halves of the keys that may sign an update of Agent Monitor (Ed25519, base64 of the SPKI bytes). The private
 * half stays with whoever publishes; `node scripts/release.ts key` makes a pair and adds its public half here. With no
 * key in it, a build never looks for updates. More than one is for moving to a new key.
 */
export const UPDATE_KEYS: string[] = [
  'MCowBQYDK2VwAyEAg1ABw64UyYJyCOQ2ahb7JE164NWkXpnxPvs9NWbNru4=',
];
