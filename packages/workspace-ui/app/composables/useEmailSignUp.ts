// Creating an account with email and password, shared by the web app's sign-up
// page and the desktop app's.
//
// Sign-up has two screens, the form and "check your email", and a page shows
// them in different frames with different titles. So the state lives here, held
// by the page, and both `SignUpForm` and `SignUpCheckEmail` are handed it. That
// way "Use a different email" goes back to the form with what was typed still in
// it, as it always has.
//
// Nothing here navigates. `submit` says whether the person is now signed in, and
// the page decides where that goes.

/**
 * @param verificationCallback Where the link in the verification email lands
 *   once it has confirmed the address: an address on the web app, because the
 *   link opens in a browser and the API only accepts its trusted origins.
 */
export function useEmailSignUp(verificationCallback: () => string) {
  const authClient = useAuthClient();

  const name = ref("");
  const email = ref("");
  const password = ref("");
  // "How did you hear about Treehouse?": optional, an option key, plus free text
  // when the answer is "Somewhere else". See utils/heardAbout.ts.
  const heardChoice = ref("");
  const heardOther = ref("");
  // "Send me product news": unticked until the person ticks it, and only then
  // do they get marketing email. The API records when they did.
  const marketingOptIn = ref(false);
  const loading = ref(false);
  const errorMessage = ref("");
  // Set once the account exists but its email is still to be confirmed: the
  // page turns into "check your email" rather than signing anyone in.
  const awaitingEmail = ref(false);
  const resent = ref(false);

  /** Create the account. Resolves true when it signed the person in. */
  async function submit(): Promise<boolean> {
    loading.value = true;
    errorMessage.value = "";
    const { data, error } = await authClient.signUp.email({
      name: name.value,
      email: email.value,
      password: password.value,
      heardAbout: heardAboutAnswer(heardChoice.value, heardOther.value),
      marketingOptIn: marketingOptIn.value,
      callbackURL: verificationCallback(),
    });
    loading.value = false;
    if (error) {
      errorMessage.value = error.message ?? "Unable to create account.";
      return false;
    }
    // No session means the deployment requires a confirmed email. The API gives
    // the same answer for an address that already has an account, so the next
    // screen says nothing about which it was.
    if (!data.token) {
      awaitingEmail.value = true;
      return false;
    }
    return true;
  }

  async function resend() {
    resent.value = false;
    errorMessage.value = "";
    const { error } = await authClient.sendVerificationEmail({
      email: email.value,
      callbackURL: verificationCallback(),
    });
    if (error) {
      errorMessage.value = error.message ?? "Unable to send another email.";
      return;
    }
    resent.value = true;
  }

  function startOver() {
    awaitingEmail.value = false;
    resent.value = false;
    errorMessage.value = "";
    password.value = "";
  }

  return {
    name,
    email,
    password,
    heardChoice,
    heardOther,
    marketingOptIn,
    loading,
    errorMessage,
    awaitingEmail,
    resent,
    submit,
    resend,
    startOver,
  };
}

export type EmailSignUp = ReturnType<typeof useEmailSignUp>;