# App Review notes — TEMPLATE (no secrets)

Paste into App Store Connect → the version → **App Review Information**. Put the account in the
**Sign-in required** fields (User name / Password) — the password is the one `reset.sh` printed;
it is never written into this file, a note, a commit or a chat. Replace `<DEMO_HOST>`.

---

Prism Workspace is the iPhone and iPad app for a self-hosted Prism Server (a workspace for pages,
databases, comments and tasks). The app has no content of its own: on first launch it asks for
the address of a Prism Server. For review we run a demo server with made-up sample content.

How to sign in:
1. Launch the app. On "Enter your server", enter: https://<DEMO_HOST> and tap Continue.
2. On "Sign in to Prism", tap "Sign in". A secure sign-in sheet opens (the server's own web page).
3. Enter the user name and password from the "Sign-in required" fields and sign in.
4. The sheet asks "Allow an app to sign in as you?". Tap "Approve".
5. The workspace opens. The "Welcome to the Prism demo" page lists things to try.

What to look at: open and edit "A living workspace"; add a comment on selected text; open the
"Launch plan" database (table and board views); create a page with "New page"; search.

Account deletion (guideline 5.1.1(v)): Settings → Account → "Delete account". It asks for the
password and deletes the account on the server. The demo server is reset afterwards; please
let us know if you need a new account during review.

Notifications: the demo server does not send push notifications, so the notification setting
can be turned on but nothing arrives. The camera and microphone are used only when you choose
to take a photo or video to attach to a page.

---

## Comms (separate app; paste this section into the Comms submission's notes)

Comms is the iPhone and iPad messaging inbox for the same kind of self-hosted Prism Server; it has no
content of its own and connects only to the server whose address you enter. For review we run a demo
server (https://<DEMO_HOST>) with a sample inbox of made-up conversations (example.com addresses, fictional people). It has no
messaging accounts connected (no iMessage, WhatsApp, Telegram or mail account), so the sample
conversations are email threads, and nothing in the demo can send a message to anyone.

How to sign in: launch Comms, enter https://<DEMO_HOST>, tap Sign in, and use the Comms user name and
password from the "Sign-in required" fields (Comms is for the server's owner account, so it uses a
different login from the Prism Workspace app). The sheet asks "Allow an app to sign in as you?": tap
"Approve".

What to try:
1. The list shows eight conversations; four are unread. Conversations are named after the people in
   them. Good starts: "Mira Chen" (subject "Launch screenshots"), the group conversation "Juniper Vale"
   (subject "Trail crew weekend", several people) and Juniper Vale's "Invoice 1042 for October".
2. Open "Mira Chen" (Launch screenshots): a three-message thread, one reply from the account owner. Tap "Show Quoted Text"
   under a message to expand the earlier mail it replies to. Tap the name to see the person's contact card and
   the other conversations with them.
3. Use the Search field: try "lighthouse" (a book-club thread) or "invoice".
4. Open the "Low Priority" folder: automated mail (a newsletter and a shop receipt) is filed there.
5. Try to reply in any conversation. Sending is switched off on the demo server: the app says
   "Sending is turned off on the server." and the message is not sent anywhere. Reactions are not offered on
   email. There is no way to reach a real person or network from the demo.

Notifications: the demo server sends no push notifications. The microphone and camera are used only
when you choose to record a voice message or take a photo to attach to a message.

Contact: <owner contact for App Review>
