# Spike 0.8: token renewal with MSAL.js in an installed PWA

Status: prepared as a test plan. It did not run. It needs the owner, a test page that the control plane serves, and the phone and desktop browsers of the owner. It runs before phase 3, step 4.
Date: 2026-11-24. Branch: `ui-architecture`.

## 1. The question

The web application signs in with Entra and PKCE (section 11 of `docs/ui-architecture.md`).
Does MSAL.js renew the access token in an installed PWA on iOS and on Android, with no new sign-in?

The known risks [not verified]:

- iOS gives an installed PWA a storage area that is separate from Safari. A sign-in in Safari does not apply to the PWA.
- Safari blocks third-party cookies. A silent renewal through a hidden iframe to `login.microsoftonline.com` can fail.
  MSAL.js 2 and later renews with the refresh token of the single-page application. The refresh token has a lifetime of 24 hours for a single-page application.
- iOS can delete the storage of a PWA that a person did not open for 7 days.
- A redirect sign-in in a standalone PWA can open in a different browser window.

## 2. What the spike needs

1. A test page with MSAL.js (`@azure/msal-browser`) and a PWA manifest. It shows: the account, the expiry time of the access token, the time of the last renewal, and the result of `acquireTokenSilent`.
2. A host for the test page with HTTPS. Use the control plane of the test tenant, or a temporary Container App. The owner must approve the deployment.
3. A redirect URI of type SPA in the Entra app registration of the test tenant. The owner must approve this change.
4. The phone of the owner, and the desktop browsers of the owner (Edge and Chrome can install a PWA). The owner has one phone.
   If the phone is not an iPhone, the iOS risks of section 1 stay [not verified].

## 3. The test steps

For the phone and for each desktop browser, the owner does these steps (on a desktop, "lock the phone" means "close the browser"):

1. Open the test page in the browser. Add it to the home screen.
2. Open the installed PWA. Sign in with redirect.
3. Record the expiry time of the access token.
4. Close the PWA. Lock the phone for 70 minutes. The access token expires after about 60 to 90 minutes.
5. Open the PWA. Push "Get token". Record: a new token with no sign-in page, a sign-in page, or an error.
6. Close the PWA for 25 hours. Do step 5 again. The refresh token of a single-page application expires after 24 hours. Expect a sign-in page. [not verified]
7. Restart the phone. Do step 5 again.

## 4. The output

None. The spike did not run.

## 5. The answer

None. [not verified]
If the PWA cannot renew a token, the control plane can keep the refresh token and give the browser a session cookie. This is the "backend for frontend" pattern. [not verified]
