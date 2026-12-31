# LockBrowserQuiz (Cloudflare version)
Proctoring for Google Forms quizzes. Teachers sign in with Google. Students join by link, without an account. Answers stay in Google Forms; this site stores only names, exits and the log.

## Try it on your computer
Install Node.js 22 or newer, then:

    npm install
    npm run demo

Open http://localhost:3000 and sign in with any @school.test address. Open the student link in a private window. The demo login only works on localhost.

## Go live
1. In the Cloudflare dashboard, open **Workers & Pages**, create an application and import this GitHub repository.
2. Use the project name `lockbrowserquiz`, the production branch `cloudflare`, no build command, and the deploy command `npx wrangler deploy`.
3. After the first deploy, note the address, e.g. https://lockbrowserquiz.YOURNAME.workers.dev. It says "Setup is not finished" until step 5.
4. In Google Cloud Console, with a school account, set the audience to **Internal**, create a **Web application** OAuth client, and add that address under **Authorized JavaScript origins**.
5. In the Worker's **Settings > Variables and Secrets**, add `GOOGLE_CLIENT_ID` as plain text and deploy.

The allowed email domain is `ALLOWED_DOMAINS` in `wrangler.jsonc`.
There is no database to create. Each quiz has its own storage in a Durable Object, so this does not use up a D1 database.
Pushing to the `cloudflare` branch updates the live site and briefly disconnects everyone. Don't push during an exam.

## Rules
- An exit is: leaving full screen, switching tab or window, or refreshing. Lost internet is logged as offline, not as an exit. It can take about 90 seconds to show.
- The student locks on the exit number you choose. The quiz creator can change it at any time and choose the extra attempts when unlocking. Other proctors can unlock for one more attempt.
- Closing the student link stops new students joining. Ending the quiz also covers the form for everyone.
- iPhones and iPads have no usable full screen for web forms, so the site watches for leaving the page. The proctor sees "no full screen on this device".
- Submitting is detected automatically for forms that open without a sign-in and have one section. The student has 30 seconds to go back if that was wrong. For other forms, a box asks the student to confirm. The form is checked when the room is created and again when the quiz starts.
- A browser cannot stop a student leaving, using a phone, or finding the form address with developer tools. Use managed Chromebooks for strict control.
- Download the log you need, then delete old rooms. Deleting a room erases its names and log.
