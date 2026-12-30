/**
 * A member's colour is their place in the group, you first: on the map, in chat and in lists. Colour 3 is for money of
 * no current member. Past three members colours repeat, so a name is always written or spoken beside them.
 */
export function memberColours(members: readonly { userId: string }[], me: string): Map<string, number> {
  const ordered = [...members].sort((a, b) => Number(b.userId === me) - Number(a.userId === me));
  return new Map(ordered.map((m, i) => [m.userId, i % 3]));
}
