/** The budget of wrong CURRENT passwords, shared by a password change and by approving a new device. */
export const CHANGE_PASSWORD_FAILURES = { account: 5, client: 10 } as const;
export const CHANGE_PASSWORD_WINDOW_MS = 10 * 60_000;
export const changePasswordKeys = (email: string, client: string) => ({
  account: `auth-change-password:acct:${email.trim().toLowerCase()}`,
  client: `auth-change-password:ip:${client}`,
});
