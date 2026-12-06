import { useSyncExternalStore } from 'react';
import type { Session } from '@supabase/supabase-js';
import { Browser } from '@capacitor/browser';
import { supabase } from './supabase';
import { isNative, platform } from './runtime';
import { forgetAccountData, syncAfterSignIn, syncBeforeSignOut, type MergeChoice } from './cloudSync';
import { getUserProfile, updateUserProfile, usernameFrom } from './userProfile';
import { bootNotifications } from './notifications';
import type { MembershipPlan } from './plan';

/* THE ACCOUNT: who is signed in, and which plan the account has.

   The plan is never taken from the device. It is read from the entitlements
   table, which only the server can write - so Premium cannot be switched on by
   editing the app's storage. */

/* The address the phone app is sent back to after Google / Apple and where the
   sign-up, password-reset and e-mail-change links open the app; registered with
   Supabase (Redirect URLs) and with the app (AndroidManifest / Info.plist). */
export const NATIVE_REDIRECT = 'app.lexistencehub://auth/callback';

export interface AuthState {
  ready: boolean; // the first session check has finished
  session: Session | null;
  email: string | null;
  plan: MembershipPlan;
  planExpiresAt: string | null; // Premium's current period end (null: free, or no end date)
  recovery: boolean; // came back from a password-reset link: a new password has to be set
}

let state: AuthState = { ready: !supabase, session: null, email: null, plan: 'free', planExpiresAt: null, recovery: false };
const listeners = new Set<() => void>();

function set(next: Partial<AuthState>) {
  state = { ...state, ...next };
  listeners.forEach(l => l());
}

export const getAuth = () => state;

/* The token the server checks on every AI request. */
export async function accessToken(): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

async function loadPlan(userId: string) {
  if (!supabase) return;
  const { data } = await supabase.from('entitlements').select('plan,expires_at').eq('user_id', userId).maybeSingle();
  if (state.session?.user.id !== userId) return; // signed out, or another account, meanwhile
  const active = data && data.plan === 'premium' && (!data.expires_at || new Date(data.expires_at) > new Date());
  const plan: MembershipPlan = active ? 'premium' : 'free';
  set({ plan, planExpiresAt: active ? data?.expires_at ?? null : null });
  if (getUserProfile().membership !== plan) {
    updateUserProfile({ membership: plan });
    bootNotifications(); // Wordrobe follows the plan
  }
}

/* Reads the plan again - after a purchase or a restore has been confirmed. */
export async function refreshPlan() {
  const userId = state.session?.user.id;
  if (userId) await loadPlan(userId);
}

/* A new account starts with the name it was created with (Google / Apple name, or the
   name typed at sign-up) instead of the placeholder "Student". */
function adoptAccountName(session: Session | null) {
  const meta = session?.user.user_metadata as { full_name?: string; name?: string } | undefined;
  const name = (meta?.full_name || meta?.name || '').trim().slice(0, 40);
  if (name && getUserProfile().name === 'Student') updateUserProfile({ name, username: usernameFrom(name) });
}

/* The team panel shows on which device an account is used (iPhone / Android / web):
   noted once on the account, the first time it is signed in on this app version. */
let platformNoted = false;
function notePlatform(session: Session | null) {
  if (!supabase || !session || platformNoted) return;
  if ((session.user.user_metadata as { platform?: string } | undefined)?.platform) return;
  platformNoted = true;
  void supabase.auth.updateUser({ data: { platform } }).catch(() => {
    platformNoted = false;
  });
}

if (supabase) {
  supabase.auth.getSession().then(({ data }) => {
    set({ ready: true, session: data.session, email: data.session?.user.email ?? null });
    if (data.session) {
      adoptAccountName(data.session);
      notePlatform(data.session);
      void loadPlan(data.session.user.id);
    }
  });
  supabase.auth.onAuthStateChange((event, session) => {
    set({ session, email: session?.user.email ?? null, ...(event === 'PASSWORD_RECOVERY' ? { recovery: true } : {}) });
    if (session) {
      adoptAccountName(session);
      notePlatform(session);
      void loadPlan(session.user.id);
    } else {
      platformNoted = false; // the next account on this device is noted too
      set({ plan: 'free', planExpiresAt: null });
    }
  });
}

export function useAuth(): AuthState {
  return useSyncExternalStore(
    l => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getAuth,
    getAuth
  );
}

const friendly = (message: string): string => {
  const m = message.toLowerCase();
  if (m.includes('invalid login')) return 'The e-mail or password is not correct.';
  if (m.includes('already registered') || m.includes('already been registered')) return 'This e-mail already has an account. Sign in instead.';
  if (m.includes('email not confirmed')) return 'Please confirm your e-mail first - we sent you a link.';
  if (m.includes('password should be')) return 'Use at least 8 characters with a letter and a number.';
  if (m.includes('rate limit') || m.includes('too many')) return 'Too many attempts. Please wait a minute and try again.';
  if (m.includes('failed to fetch') || m.includes('network')) return 'No connection. Please check your internet and try again.';
  return message;
};

function fail(error: { message: string } | null): never | void {
  if (error) throw new Error(friendly(error.message));
}

/* Creates the account. With e-mail confirmation on (recommended) the student
   confirms through the link in the e-mail and then signs in. */
export async function signUp(email: string, password: string, name: string): Promise<'confirm-email' | 'signed-in'> {
  if (!supabase) throw new Error('Accounts are not available yet.');
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { name }, emailRedirectTo: isNative ? NATIVE_REDIRECT : window.location.origin },
  });
  fail(error);
  return data.session ? 'signed-in' : 'confirm-email';
}

export async function signIn(email: string, password: string): Promise<void> {
  if (!supabase) throw new Error('Accounts are not available yet.');
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  fail(error);
}

export async function signInWithProvider(provider: 'google' | 'apple'): Promise<void> {
  if (!supabase) throw new Error('Accounts are not available yet.');
  if (!isNative) {
    const { error } = await supabase.auth.signInWithOAuth({ provider, options: { redirectTo: window.location.origin } });
    fail(error);
    return;
  }
  // The app: sign in through the system browser and come back by deep link.
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo: NATIVE_REDIRECT, skipBrowserRedirect: true },
  });
  fail(error);
  if (data?.url) await Browser.open({ url: data.url, presentationStyle: 'popover' });
}

/* Sign in with Apple on iPhone: Apple's own sheet (Face ID), no browser.
   Apple signs an identity token; Supabase checks it against the app's bundle id
   (Authentication -> Providers -> Apple -> Client IDs: app.lexistencehub), so no
   OAuth secret has to be kept up to date. A one-time nonce ties the token to this
   sign-in: Apple gets its SHA-256, Supabase the original and compares the two. */
/** true once signed in; false when the student closed Apple's sheet. */
export async function signInWithAppleNative(): Promise<boolean> {
  if (!supabase) throw new Error('Accounts are not available yet.');
  const { SignInWithApple } = await import('@capacitor-community/apple-sign-in');
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const nonce = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce));
  const hashedNonce = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');

  let result;
  try {
    result = await SignInWithApple.authorize({
      clientId: 'app.lexistencehub',
      redirectURI: '',
      scopes: 'email name',
      nonce: hashedNonce,
    });
  } catch (err: any) {
    // Closing Apple's sheet is not an error worth showing.
    if (/cancel|1001/i.test(String(err?.message ?? err))) return false;
    throw new Error('Apple sign-in could not be completed. Please try again.');
  }

  const { identityToken, givenName, familyName } = result.response;
  const { error } = await supabase.auth.signInWithIdToken({ provider: 'apple', token: identityToken, nonce });
  fail(error);
  // Apple sends the name only the very first time: keep it on the account.
  const fullName = [givenName, familyName].filter(Boolean).join(' ').trim();
  if (fullName) await supabase.auth.updateUser({ data: { full_name: fullName } });
  return true;
}

/* The deep link with the sign-in code arrives here (see bootNative). */
export async function handleAuthDeepLink(url: string): Promise<boolean> {
  if (!supabase || !url.startsWith(NATIVE_REDIRECT)) return false;
  try {
    await Browser.close();
  } catch {
    /* the browser may already be closed */
  }
  const params = new URL(url).searchParams;
  const code = params.get('code');
  if (!code) return true; // an error came back; AccountSyncGate shows it
  const { error } = await supabase.auth.exchangeCodeForSession(code);
  if (error) console.warn('[auth] code exchange failed', error.message);
  return true;
}

export async function sendPasswordReset(email: string): Promise<void> {
  if (!supabase) throw new Error('Accounts are not available yet.');
  const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: isNative ? NATIVE_REDIRECT : window.location.origin });
  fail(error);
}

/* A new e-mail is confirmed through links sent by Supabase; a new password needs
   the current one (checked by signing in again) - see AccountPage. */
export async function changeEmail(newEmail: string): Promise<void> {
  if (!supabase) throw new Error('Accounts are not available yet.');
  const { error } = await supabase.auth.updateUser({ email: newEmail }, { emailRedirectTo: isNative ? NATIVE_REDIRECT : window.location.origin });
  fail(error);
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  if (!supabase || !state.email) throw new Error('Please sign in first.');
  const check = await supabase.auth.signInWithPassword({ email: state.email, password: currentPassword });
  if (check.error) throw new Error('Your current password is not correct.');
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  fail(error);
}

/* After a password-reset link: the new password is set on the recovery session. */
export async function finishPasswordRecovery(newPassword: string): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  fail(error);
  set({ recovery: false });
}

/* Brings this device and the account together; 'choose' means the student has to
   pick between the data on the device and the data in the account. */
export async function mergeAfterSignIn(choice?: MergeChoice): Promise<'done' | 'choose'> {
  const id = state.session?.user.id ?? (await supabase?.auth.getSession())?.data.session?.user.id;
  if (!id) return 'done';
  const result = await syncAfterSignIn(id, choice);
  if (result === 'done') {
    // The account's documents were just read in: the name and the plan (which only the
    // server decides) go on top of them, and the reminders follow the account's settings.
    adoptAccountName(state.session);
    await Promise.race([loadPlan(id).catch(() => {}), new Promise(resolve => window.setTimeout(resolve, 3000))]);
    bootNotifications();
  }
  return result;
}

export async function signOut(): Promise<void> {
  if (!supabase) return;
  await syncBeforeSignOut();
  // Without a connection the server call fails and the session would stay on the phone.
  const { error } = await supabase.auth.signOut();
  if (error) await supabase.auth.signOut({ scope: 'local' });
  forgetAccountData();
}

/* After the server deleted the account: the session and everything on this device go. */
export async function leaveDeletedAccount(): Promise<void> {
  if (supabase) {
    const { error } = await supabase.auth.signOut();
    if (error) await supabase.auth.signOut({ scope: 'local' });
  }
  forgetAccountData(true);
}
