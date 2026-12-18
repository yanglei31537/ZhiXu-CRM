/** Keep legacy usernames while allowing the employee's email as the login name. */
export function validAccountIdentifier(value: string) {
  return /^[a-zA-Z0-9_.-]{3,32}$/.test(value) || (value.length <= 254 && /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,}$/.test(value));
}
