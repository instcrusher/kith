import { authClient } from "@/lib/auth/client";

const BEARER_KEY = "grok-auth.bearer-token";

function rememberToken(response: Response) {
  const token = response.headers.get("set-auth-token");
  if (!token || typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(BEARER_KEY, token);
  } catch {
    /* storage unavailable */
  }
}

function messageFrom(error: { message?: string } | null, fallback: string) {
  const raw = error?.message?.trim();
  if (!raw) return fallback;
  if (/already exists|user already/i.test(raw)) {
    return "That email already has an account. Switch to Sign in.";
  }
  if (/invalid email or password|invalid credentials|user not found/i.test(raw)) {
    return "That email and password don’t match. Try again, or create an account.";
  }
  if (/password/i.test(raw) && /8|short|length/i.test(raw)) {
    return "Use a password of at least 8 characters.";
  }
  return raw;
}

async function settle() {
  try {
    await authClient.getSession();
  } catch {
    /* session store refreshes on the next read */
  }
}

export async function signInWithEmail(email: string, password: string) {
  const { error } = await authClient.signIn.email({
    email,
    password,
    callbackURL: "/",
    fetchOptions: {
      onSuccess(ctx) {
        rememberToken(ctx.response);
      },
    },
  });
  if (error) throw new Error(messageFrom(error, "Could not sign in."));
  await settle();
}

export async function signUpWithEmail(name: string, email: string, password: string) {
  const { error } = await authClient.signUp.email({
    name,
    email,
    password,
    callbackURL: "/",
    fetchOptions: {
      onSuccess(ctx) {
        rememberToken(ctx.response);
      },
    },
  });
  if (error) throw new Error(messageFrom(error, "Could not create the account."));
  await settle();
}
